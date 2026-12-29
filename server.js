// ----------------------------------------
// Controle do cron (evita duplicação)
// ----------------------------------------

import express from "express";
import cors from "cors";
import { MongoClient } from "mongodb";
import { iniciarCronJobs } from "./cron-jobs.js";
import { atualizarStatusVenda } from "./services/vendas-service.js";
import bcrypt from "bcryptjs";

import {
    createHmac,
    randomBytes,
    timingSafeEqual,
    createCipheriv,
    createDecipheriv
} from "node:crypto";

const app = express();

app.use(cors());
app.use(express.json());

const client = new MongoClient(process.env.MONGO_URL);

let db;
let cronIniciado = false;

// =====================================================
// CRIPTOGRAFIA DOS DADOS ASAAS DOS AGENTES
// =====================================================

function obterChaveAgentes() {

    const chave = process.env.AGENTES_CRYPTO_KEY;

    if (!chave || !/^[a-fA-F0-9]{64}$/.test(chave)) {
        throw new Error("AGENTES_CRYPTO_KEY ausente ou inválida.");
    }

    return Buffer.from(chave, "hex");
}


// =====================================================
// GERAR ID ÚNICO
// =====================================================

function gerarId() {
    return randomBytes(9)
        .toString("base64url")
        .toUpperCase();
}


// =====================================================
// CRIPTOGRAFAR
// =====================================================

function criptografarAgente(valor) {

    if (!valor) return null;

    const chave = obterChaveAgentes();

    const iv = randomBytes(12);

    const cipher = createCipheriv(
        "aes-256-gcm",
        chave,
        iv
    );

    const criptografado = Buffer.concat([
        cipher.update(String(valor), "utf8"),
        cipher.final()
    ]);

    const tag = cipher.getAuthTag();

    return [
        iv.toString("hex"),
        tag.toString("hex"),
        criptografado.toString("hex")
    ].join(":");
}


// =====================================================
// DESCRIPTOGRAFAR
// =====================================================

function descriptografarAgente(valor) {

    if (!valor) return null;

    const partes = String(valor).split(":");

    if (partes.length !== 3) {
        throw new Error("Formato de dado criptografado inválido.");
    }

    const [ivHex, tagHex, dadosHex] = partes;

    const decipher = createDecipheriv(
        "aes-256-gcm",
        obterChaveAgentes(),
        Buffer.from(ivHex, "hex")
    );

    decipher.setAuthTag(Buffer.from(tagHex, "hex"));

    const resultado = Buffer.concat([
        decipher.update(Buffer.from(dadosHex, "hex")),
        decipher.final()
    ]);

    return resultado.toString("utf8");
}


// =====================================================
// CONECTAR AO MONGODB
// =====================================================

async function conectarBanco() {

    await client.connect();

    db = client.db(process.env.MONGO_DB);

    app.locals.db = db;
    app.locals.client = client;

    // =============================================
    // COLEÇÃO DE RECUPERAÇÃO DE SENHAS
    // =============================================

    const recuperacaoCollection = db.collection(
        "recuperacao_senhas"
    );

    
    // =============================================
// COLEÇÃO DE RECUPERAÇÃO DOS AGENTES
// =============================================

const colecoesAgentes = await db.listCollections(
    { name: "recuperacao_agentes" },
    { nameOnly: true }
).toArray();

if (colecoesAgentes.length === 0) {
    await db.createCollection("recuperacao_agentes");
    console.log("✅ Coleção recuperacao_agentes criada.");
}

const recuperacaoAgentesCollection = db.collection(
    "recuperacao_agentes"
);

// Índice único por e-mail, sem cliente_id
await recuperacaoAgentesCollection.createIndex(
    { email: 1 },
    {
        unique: true,
        name: "recuperacao_agentes_email_unique"
    }
);

// Limpeza automática dos registros expirados
await recuperacaoAgentesCollection.createIndex(
    { limpezaEm: 1 },
    {
        expireAfterSeconds: 0,
        name: "recuperacao_agentes_ttl"
    }
);

console.log("✅ Coleção recuperacao_agentes preparada.");


// =====================================================
// PREPARAR COLEÇÃO AGENTES
// =====================================================

const agentesCollection = db.collection("agentes");

await agentesCollection.createIndex(
    { email: 1 },
    {
        unique: true,
        name: "agentes_email_unique"
    }
);

await agentesCollection.createIndex(
    { documento: 1 },
    {
        unique: true,
        name: "agentes_documento_unique"
    }
);

console.log("✅ Coleção agentes preparada.");


    // =============================================
    // GARANTIR QUE A COLEÇÃO EXISTA
    // =============================================

    const colecoes = await db.listCollections(
        { name: "recuperacao_senhas" },
        { nameOnly: true }
    ).toArray();

    if (colecoes.length === 0) {

        await db.createCollection("recuperacao_senhas");

        console.log("✅ Coleção recuperacao_senhas criada.");

    }

    // =============================================
    // 1. ÍNDICE ÚNICO: EMAIL + CLIENTE
    // =============================================

    const indices = await recuperacaoCollection.indexes();

    const indiceExistente = indices.find(
        index => index.name === "recuperacao_email_cliente"
    );

    // Remove o índice antigo se não for único
    if (indiceExistente && indiceExistente.unique !== true) {

        await recuperacaoCollection.dropIndex(
            "recuperacao_email_cliente"
        );
    }

    // Cria o índice único
    await recuperacaoCollection.createIndex(
        {
            email: 1,
            cliente_id: 1
        },
        {
            unique: true,
            name: "recuperacao_email_cliente"
        }
    );

    // =============================================
    // 2. ÍNDICE DE EXPIRAÇÃO AUTOMÁTICA
    // =============================================

    const indiceTTL = indices.find(
        index => index.name === "recuperacao_expiracao_ttl"
    );

    // Remove o índice antigo baseado em expiracao
    if (indiceTTL) {

        await recuperacaoCollection.dropIndex(
            "recuperacao_expiracao_ttl"
        );
    }

    // Cria o índice baseado em limpezaEm
    await recuperacaoCollection.createIndex(
        {
            limpezaEm: 1
        },
        {
            expireAfterSeconds: 0,
            name: "recuperacao_expiracao_ttl"
        }
    );

    console.log("✅ Coleção recuperacao_senhas preparada.");
    console.log("✅ MongoDB conectado");

    // =============================================
    // 3. INICIAR CRON
    // =============================================

    if (!cronIniciado) {

        iniciarCronJobs(db, client);

        cronIniciado = true;
    }
}


// =====================================================
// AUTENTICAÇÃO DAS ROTAS DE RECUPERAÇÃO
// =====================================================

function validarSecretRecuperacao(req) {

    const segredoServidor = process.env.RECUPERACAO_API_SECRET;

    const segredoRecebido = String(
        req.headers["x-recuperacao-secret"] || ""
    );

    if (!segredoServidor || !segredoRecebido) {
        return false;
    }

    const esperado = Buffer.from(segredoServidor);
    const recebido = Buffer.from(segredoRecebido);

    if (esperado.length !== recebido.length) {
        return false;
    }

    return timingSafeEqual(esperado, recebido);
}


// =====================================================
// GERAR HASH HMAC
// =====================================================

function gerarHashRecuperacao(valor) {

    const segredo = process.env.RECUPERACAO_SECRET;

    if (!segredo) {
        throw new Error(
            "RECUPERACAO_SECRET não configurado."
        );
    }

    return createHmac("sha256", segredo)
        .update(String(valor))
        .digest("hex");
}


// =====================================================
// INICIAR SERVIDOR
// =====================================================

async function startServer() {

    try {

        await conectarBanco();

        app.listen(process.env.PORT || 3000, () => {

            console.log("🚀 Servidor rodando");

        });

    } catch (erro) {

        console.error("❌ Erro fatal:", erro);

        process.exit(1);
    }
}

// ----------------------------------------
// Funções auxiliares
// ----------------------------------------
function senhaValida(senha) {
  const regex = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[\W_]).{8,}$/;
  return regex.test(senha);
}


// =====================================================
// HELPERS - AGENTES
// =====================================================

function normalizarEmailAgente(email) {
    return String(email || "").trim().toLowerCase();
}

function limparDocumentoAgente(documento) {
    return String(documento || "").replace(/\D/g, "");
}

function gerarIdAgente() {
    return "AGT" + randomBytes(8).toString("hex").toUpperCase();
}


// 🔖 Constantes de ações de histórico
const ACAO_HISTORICO = {
  BLOQUEIO: "bloqueio",
  DESBLOQUEIO: "desbloqueio"
};

// 🔖 Constantes de ações de histórico de propriedades
const ACAO_HISTORICO_PROPRIEDADE = {

  ATUALIZACAO: "atualizacao_propriedade",

  ALTERACAO_PERCENTUAL: "alteracao_percentual",

  CORRECAO_AUTOMATICA: "correcao_automatica",

  ALTERACAO_DADOS: "alteracao_dados"

};

// =====================================================
// AUTENTICAÇÃO DAS ROTAS DE AGENTES
// =====================================================

function validarSecretAgentes(req) {

    const segredoServidor = process.env.AGENTES_API_SECRET;

    const segredoRecebido = String(
        req.headers["x-agentes-secret"] || ""
    );

    if (!segredoServidor || !segredoRecebido) {
        return false;
    }

    const esperado = Buffer.from(segredoServidor);
    const recebido = Buffer.from(segredoRecebido);

    if (esperado.length !== recebido.length) {
        return false;
    }

    return timingSafeEqual(esperado, recebido);
}



// =====================================================
// SESSÃO SEGURA DOS AGENTES
// =====================================================

const TEMPO_SESSAO_AGENTE = 12 * 60 * 60 * 1000; // 12 horas

function gerarHashSessaoAgente(token) {

    const segredo = process.env.AGENTES_SESSION_SECRET;

    if (!segredo || segredo.length < 32) {
        throw new Error("AGENTES_SESSION_SECRET não configurado corretamente.");
    }

    return createHmac("sha256", segredo)
        .update(String(token))
        .digest("hex");
}


// =====================================================
// VALIDAR TOKEN E IDENTIDADE DO AGENTE
// =====================================================


async function validarSessaoAgente(db, agenteId, token) {

    const id = String(agenteId || "").trim();
    const tokenRecebido = String(token || "").trim();

    // ---------------------------------------------
    // 1. VALIDAR IDENTIFICAÇÃO E TOKEN
    // ---------------------------------------------

    if (!id || !/^[a-f0-9]{64}$/i.test(tokenRecebido)) {
        return null;
    }

    // ---------------------------------------------
    // 2. GERAR HASH DO TOKEN
    // ---------------------------------------------

    const tokenHash = gerarHashSessaoAgente(tokenRecebido);

    // ---------------------------------------------
    // 3. LOCALIZAR SESSÃO VÁLIDA
    // ---------------------------------------------

    const sessao = await db.collection("sessoes_agentes").findOne({
        agente_id: id,
        tokenHash,
        revogado: false,
        expiracao: { $gt: new Date() }
    });

    if (!sessao) {
        return null;
    }

    // ---------------------------------------------
    // 4. LOCALIZAR AGENTE AUTORIZADO
    // ---------------------------------------------

    const agente = await db.collection("agentes").findOne({
        _id: id,
        status: { $in: ["ativo", "pendente"] }
    });

    if (!agente) {
        return null;
    }

    return agente;
}



// =====================================================
// CADASTRAR AGENTE
// POST /agentes
// =====================================================

app.post("/agentes", async (req, res) => {

    try {

        // =================================================
        // 1. AUTENTICAR WIX -> RENDER
        // =================================================

        if (!validarSecretAgentes(req)) {
            return res.status(401).json({
                ok: false,
                mensagem: "Não autorizado."
            });
        }

        const db = req.app.locals.db;

        // =================================================
        // 2. RECEBER TODOS OS DADOS
        // =================================================

        const {
            nome,
            documento,
            creci,
            estado,
            cep,
            logradouro,
            numero,
            complemento,
            bairro,
            municipio,
            uf,
            email,
            fone1,
            fone2,
            obs,
            birthDate,
            senha,
            walletId,
            accountId
        } = req.body || {};

        // =================================================
        // 3. NORMALIZAR DADOS
        // =================================================

        const nomeFormatado = String(nome || "")
            .trim()
            .toUpperCase();

        const documentoFormatado =
            limparDocumentoAgente(documento);

        const emailFormatado =
            normalizarEmailAgente(email);

        const fone1Formatado =
            limparDocumentoAgente(fone1);

        const fone2Formatado =
            limparDocumentoAgente(fone2);

        const cepFormatado =
            limparDocumentoAgente(cep);

        const senhaFormatada = String(senha || "");

        const walletFormatado =
            String(walletId || "").trim();

        const accountFormatado =
            String(accountId || "").trim();

        // =================================================
        // 4. VALIDAR CAMPOS OBRIGATÓRIOS
        // =================================================

        if (
            !nomeFormatado ||
            !documentoFormatado ||
            !emailFormatado ||
            !fone1Formatado ||
            !senhaFormatada ||
            !walletFormatado ||
            !accountFormatado
        ) {
            return res.status(400).json({
                ok: false,
                mensagem: "Preencha todos os campos obrigatórios."
            });
        }

        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailFormatado)) {
            return res.status(400).json({
                ok: false,
                mensagem: "E-mail inválido."
            });
        }

        if (
            documentoFormatado.length !== 11 &&
            documentoFormatado.length !== 14
        ) {
            return res.status(400).json({
                ok: false,
                mensagem: "CPF ou CNPJ inválido."
            });
        }

        // =================================================
        // 5. VERIFICAR DUPLICIDADE
        // =================================================

        const existente = await db.collection("agentes").findOne({
            $or: [
                { email: emailFormatado },
                { documento: documentoFormatado }
            ]
        });

        if (existente) {

            const mensagem =
                existente.email === emailFormatado
                    ? "Este e-mail já está cadastrado."
                    : "Este CPF/CNPJ já está cadastrado.";

            return res.status(409).json({
                ok: false,
                mensagem
            });
        }

        // =================================================
        // 6. HASH DA SENHA
        // =================================================

        const senhaHash = await bcrypt.hash(
            senhaFormatada,
            12
        );

        // =================================================
        // 7. CRIPTOGRAFAR DADOS ASAAS
        // =================================================

        const walletCriptografada =
            criptografarAgente(walletFormatado);

        const accountCriptografada =
            criptografarAgente(accountFormatado);

        // =================================================
        // 8. GERAR ID
        // =================================================

        const agenteId = gerarIdAgente();

        const agora = new Date();

        // =================================================
        // 9. MONTAR DOCUMENTO COMPLETO
        // =================================================

        const novoAgente = {

            _id: agenteId,

            nome: nomeFormatado,

            tipo: "parceiro",

            documento: documentoFormatado,

	    creci: String(creci || "").trim(),

	    estado: String(estado || "").trim().toUpperCase(),

            cep: cepFormatado,

            logradouro: String(logradouro || "").trim(),

            numero: String(numero || "").trim(),

            complemento: String(complemento || "").trim(),

            bairro: String(bairro || "").trim(),

            municipio: String(municipio || "").trim(),

            uf: String(uf || "").trim().toUpperCase(),

            email: emailFormatado,

            fone1: fone1Formatado,

            fone2: fone2Formatado,

            obs: String(obs || "").trim(),

            birthDate: birthDate || "",

            // Hash irreversível
            senha: senhaHash,

            // Criptografia reversível AES-256-GCM
            walletId: walletCriptografada,

            accountId: accountCriptografada,

            // Aprovação controlada pelo servidor
            status: "pendente",

	    percentual: 30,

            dataCadastro: agora,

            atualizadoEm: agora

        };

        // =================================================
        // 10. INSERIR NO MONGODB
        // =================================================

        await db.collection("agentes").insertOne(novoAgente);

        console.log("✅ AGENTE CADASTRADO:", {
            agente_id: agenteId,
            email: emailFormatado,
            status: "pendente"
        });

        // =================================================
        // 11. RETORNAR
        // =================================================

        return res.status(201).json({

            ok: true,

            agente_id: agenteId,

            nome: nomeFormatado,

            status: "pendente",

            mensagem: "Cadastro recebido com sucesso. Aguarde a aprovação."

        });

    } catch (erro) {

        if (erro.code === 11000) {
            return res.status(409).json({
                ok: false,
                mensagem: "E-mail ou documento já cadastrado."
            });
        }

        console.error("❌ ERRO CADASTRO AGENTE:", erro);

        return res.status(500).json({
            ok: false,
            mensagem: "Erro ao cadastrar agente."
        });

    }

});


 // =====================================================
 // CONSULTAR AGENTE PARA LOGIN
 // POST /agentes/consultar-login
 // =====================================================

app.post("/agentes/consultar-login", async (req, res) => {

    try {

        // =================================================
        // 1. AUTENTICAR WIX -> RENDER
        // =================================================

        if (!validarSecretAgentes(req)) {
            return res.status(401).json({
                ok: false,
                mensagem: "Não autorizado."
            });
        }

        const db = req.app.locals.db;

        // =================================================
        // 2. RECEBER E-MAIL
        // =================================================

        const email = normalizarEmailAgente(req.body?.email);

        if (!email) {
            return res.status(400).json({
                ok: false,
                mensagem: "Informe seu e-mail."
            });
        }

        // =================================================
        // 3. CONSULTAR AGENTE
        // =================================================

        const agente = await db.collection("agentes").findOne(
            { email },
            {
                projection: {
                    _id: 1,
                    status: 1,
                    tipo: 1
                }
            }
        );

        // =================================================
        // 4. AGENTE NÃO ENCONTRADO
        // =================================================

        if (!agente) {
            return res.json({
                ok: false,
                encontrado: false,
                permitido: false,
                mensagem: "E-mail não encontrado."
            });
        }

        // =================================================
        // 5. VALIDAR TIPO
        // =================================================

        if (!["parceiro", "plataforma"].includes(agente.tipo)) {
            return res.json({
                ok: true,
                encontrado: true,
                permitido: false,
                mensagem: "Tipo de agente não configurado."
            });
        }

        // =================================================
        // 6. VALIDAR STATUS CADASTRAL
        // =================================================

        if (!["ativo", "pendente", "bloqueado"].includes(agente.status)) {
            return res.json({
                ok: true,
                encontrado: true,
                permitido: false,
                mensagem: "Status do cadastro não reconhecido."
            });
        }

        // =================================================
        // 7. LIBERAR CONSULTA
        // =================================================

        return res.json({
            ok: true,
            encontrado: true,
            permitido: true,
            status: agente.status,
            mensagem: "Agente localizado."
        });

    } catch (erro) {

        console.error("❌ ERRO CONSULTA AGENTE:", erro);

        return res.status(500).json({
            ok: false,
            mensagem: "Erro ao consultar agente."
        });

    }

});



 // =====================================================
 // LOGIN AGENTE
 // POST /agentes/login
 // =====================================================

app.post("/agentes/login", async (req, res) => {

    try {

        // =================================================
        // 1. AUTENTICAR WIX -> RENDER
        // =================================================

        if (!validarSecretAgentes(req)) {
            return res.status(401).json({
                ok: false,
                mensagem: "Não autorizado."
            });
        }

        const db = req.app.locals.db;

        // =================================================
        // 2. RECEBER DADOS
        // =================================================

        const email = normalizarEmailAgente(req.body?.email);
        const senha = String(req.body?.senha || "");

        if (!email || !senha) {
            return res.status(400).json({
                ok: false,
                mensagem: "E-mail e senha são obrigatórios."
            });
        }

        // =================================================
        // 3. BUSCAR AGENTE
        // =================================================

        const agente = await db.collection("agentes").findOne({
            email
        });

        if (!agente) {
            return res.json({
                ok: false,
                mensagem: "E-mail ou senha incorretos."
            });
        }

        // =================================================
        // 4. VALIDAR TIPO
        // =================================================

        if (!["parceiro", "plataforma"].includes(agente.tipo)) {
            return res.status(403).json({
                ok: false,
                mensagem: "Tipo de agente não configurado."
            });
        }

        // =================================================
        // 5. VALIDAR STATUS
        // =================================================

        if (agente.status === "bloqueado") {
            return res.json({
                ok: false,
                status: agente.status,
                mensagem: "Seu cadastro está bloqueado."
            });
        }

        if (!["ativo", "pendente"].includes(agente.status)) {
            return res.json({
                ok: false,
                status: agente.status,
                mensagem: "Status do cadastro não reconhecido."
            });
        }

        // =================================================
        // 6. VALIDAR SENHA
        // =================================================

        const senhaCorreta = await bcrypt.compare(
            senha,
            agente.senha
        );

        if (!senhaCorreta) {
            return res.json({
                ok: false,
                mensagem: "E-mail ou senha incorretos."
            });
        }

        // =================================================
        // 7. GERAR TOKEN DE SESSÃO
        // =================================================

        const tokenSessao = randomBytes(32).toString("hex");

        const tokenHash = gerarHashSessaoAgente(tokenSessao);

        const agora = new Date();

        const expiracao = new Date(
            agora.getTime() + TEMPO_SESSAO_AGENTE
        );

        // =================================================
        // 8. REGISTRAR SESSÃO NO MONGODB
        // =================================================

        await db.collection("sessoes_agentes").insertOne({

            agente_id: agente._id,

            tokenHash,

            criadoEm: agora,

            expiracao,

            revogado: false

        });

        // =================================================
        // 9. RETORNAR DADOS DO LOGIN
        // =================================================

        console.log("LOGIN AGENTE AUTORIZADO:", {
            agente_id: agente._id,
            tipo: agente.tipo,
            status: agente.status
        });

        return res.json({

            ok: true,

            agente_id: agente._id,

            nome: agente.nome,

            tipo: agente.tipo,

            status: agente.status,

            tokenSessao,

            expiracao,

            mensagem: "Login realizado com sucesso."

        });

    } catch (erro) {

        console.error("❌ ERRO LOGIN AGENTE:", erro);

        return res.status(500).json({
            ok: false,
            mensagem: "Erro interno ao realizar login."
        });

    }

});


 // =====================================================
 // CONSULTAR CADASTRO DO AGENTE LOGADO
 // POST /agentes/consultar-cadastro
 // =====================================================

app.post("/agentes/consultar-cadastro", async (req, res) => {

    try {

        // 1. AUTENTICAR WIX -> RENDER

        if (!validarSecretAgentes(req)) {
            return res.status(401).json({
                ok: false,
                mensagem: "Não autorizado."
            });
        }

        const db = req.app.locals.db;

        // 2. RECEBER DADOS

        const agenteId = String(req.body?.agente_id || "").trim();
        const tokenSessao = String(req.body?.tokenSessao || "").trim();

        if (!agenteId || !tokenSessao) {
            return res.status(400).json({
                ok: false,
                mensagem: "Identificação da sessão não informada."
            });
        }

        // 3. VALIDAR TOKEN

        const tokenHash = gerarHashSessaoAgente(tokenSessao);

        const agora = new Date();

        const sessaoAgente = await db.collection("sessoes_agentes").findOne({
            agente_id: agenteId,
            tokenHash,
            revogado: false,
            expiracao: { $gt: agora }
        });

        if (!sessaoAgente) {
            return res.status(401).json({
                ok: false,
                mensagem: "Sessão inválida ou expirada."
            });
        }

        // 4. BUSCAR CADASTRO DO PRÓPRIO AGENTE

        const agente = await db.collection("agentes").findOne(
            { _id: agenteId },
            {
                projection: {
                    _id: 1,
                    nome: 1,
                    documento: 1,
                    creci: 1,
                    estado: 1,
                    cep: 1,
                    logradouro: 1,
                    numero: 1,
                    complemento: 1,
                    bairro: 1,
                    municipio: 1,
                    uf: 1,
                    email: 1,
                    fone1: 1,
                    fone2: 1,
                    obs: 1,
                    status: 1
                }
            }
        );

        if (!agente) {
            return res.status(404).json({
                ok: false,
                mensagem: "Cadastro do agente não encontrado."
            });
        }

        // 5. RETORNAR DADOS CADASTRAIS

        return res.json({
            ok: true,
            agente: {
                nome: agente.nome || "",
                documento: agente.documento || "",
                creci: agente.creci || "",
                estado: agente.estado || "",
                cep: agente.cep || "",
                logradouro: agente.logradouro || "",
                numero: agente.numero || "",
                complemento: agente.complemento || "",
                bairro: agente.bairro || "",
                municipio: agente.municipio || "",
                uf: agente.uf || "",
                email: agente.email || "",
                fone1: agente.fone1 || "",
                fone2: agente.fone2 || "",
                obs: agente.obs || "",
                status: agente.status || ""
            }
        });

    } catch (erro) {

        console.error("❌ ERRO CONSULTAR CADASTRO AGENTE:", erro);

        return res.status(500).json({
            ok: false,
            mensagem: "Erro ao consultar cadastro do agente."
        });

    }

});


// =====================================================
// VERIFICAR SE E-MAIL JÁ ESTÁ CADASTRADO EM AGENTES
// POST /agentes/verificar-email
// =====================================================

app.post("/agentes/verificar-email", async (req, res) => {

    try {

        // ---------------------------------------------
        // 1. VALIDAR SECRET
        // ---------------------------------------------

        if (!validarSecretAgentes(req)) {
            return res.status(401).json({
                ok: false,
                mensagem: "Não autorizado."
            });
        }

        const agenteId = String(req.body.agente_id || "").trim();

        const tokenSessao = String(req.body.tokenSessao || "").trim();

        const email = String(req.body.email || "")
            .trim()
            .toLowerCase();

        if (!agenteId || !tokenSessao || !email) {
            return res.status(400).json({
                ok: false,
                mensagem: "Informe os dados necessários."
            });
        }

        // ---------------------------------------------
        // 2. VALIDAR SESSÃO DO AGENTE
        // ---------------------------------------------

        const tokenHash = gerarHashSessaoAgente(tokenSessao);

        const sessaoAgente = await db
            .collection("sessoes_agentes")
            .findOne({
                agente_id: agenteId,
                tokenHash,
                revogado: false,
                expiracao: { $gt: new Date() }
            });

        if (!sessaoAgente) {
            return res.status(401).json({
                ok: false,
                mensagem: "Sessão inválida ou expirada."
            });
        }

        // ---------------------------------------------
        // 3. VERIFICAR OUTRO AGENTE COM O MESMO E-MAIL
        // ---------------------------------------------

        const agenteExistente = await db
            .collection("agentes")
            .findOne({
                email,
                _id: { $ne: agenteId }
            });

        if (agenteExistente) {
            return res.json({
                ok: true,
                disponivel: false,
                mensagem: "Este e-mail já está cadastrado."
            });
        }

        // ---------------------------------------------
        // 4. E-MAIL DISPONÍVEL
        // ---------------------------------------------

        return res.json({
            ok: true,
            disponivel: true,
            mensagem: "E-mail disponível."
        });

    } catch (erro) {

        console.error(
            "❌ ERRO /agentes/verificar-email:",
            erro
        );

        return res.status(500).json({
            ok: false,
            mensagem: "Erro ao verificar e-mail."
        });
    }

});


// =====================================================
// VERIFICAR E-MAIL DISPONÍVEL PARA NOVO CADASTRO
// POST /agentes/verificar-email-cadastro
// =====================================================

app.post("/agentes/verificar-email-cadastro", async (req, res) => {

    try {

        // ---------------------------------------------
        // 1. VALIDAR SECRET WIX -> RENDER
        // ---------------------------------------------

        if (!validarSecretAgentes(req)) {

            return res.status(401).json({
                ok: false,
                mensagem: "Não autorizado."
            });

        }

        // ---------------------------------------------
        // 2. CAPTURAR E NORMALIZAR E-MAIL
        // ---------------------------------------------

        const email = normalizarEmailAgente(
            req.body.email
        );

        if (!email) {

            return res.status(400).json({
                ok: false,
                mensagem: "Informe o e-mail."
            });

        }

        // ---------------------------------------------
        // 3. VALIDAR FORMATO
        // ---------------------------------------------

        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {

            return res.status(400).json({
                ok: false,
                mensagem: "E-mail inválido."
            });

        }

        // ---------------------------------------------
        // 4. CONSULTAR COLEÇÃO AGENTES
        // ---------------------------------------------

        const agenteExistente = await db
            .collection("agentes")
            .findOne({
                email
            });

        // ---------------------------------------------
        // 5. E-MAIL JÁ CADASTRADO
        // ---------------------------------------------

        if (agenteExistente) {

            return res.json({
                ok: true,
                disponivel: false,
                mensagem: "Este e-mail já está cadastrado."
            });

        }

        // ---------------------------------------------
        // 6. E-MAIL DISPONÍVEL
        // ---------------------------------------------

        return res.json({
            ok: true,
            disponivel: true,
            mensagem: "E-mail disponível."
        });

    } catch (erro) {

        console.error(
            "❌ ERRO /agentes/verificar-email-cadastro:",
            erro
        );

        return res.status(500).json({
            ok: false,
            mensagem: "Erro ao verificar e-mail."
        });

    }

});


// =====================================================
// 1. BUSCAR AGENTE PELO E-MAIL
// POST /recuperacao/agentes/buscar
// =====================================================

app.post("/recuperacao/agentes/buscar", async (req, res) => {

    try {

        if (!validarSecretRecuperacao(req)) {
            return res.status(401).json({
                ok: false,
                mensagem: "Não autorizado."
            });
        }

        const email = String(req.body.email || "")
            .trim()
            .toLowerCase();

        if (!email) {
            return res.status(400).json({
                ok: false,
                mensagem: "Informe o e-mail."
            });
        }

        const agente = await db.collection("agentes").findOne({
            email
        });

        if (!agente) {
            return res.status(200).json({
                ok: true,
                encontrado: false,
                permitido: false,
                mensagem: "Parceiro não encontrado."
            });
        }

        // A SITUAÇÃO É DEFINIDA EXCLUSIVAMENTE PELO STATUS

        if (agente.status !== "ativo") {

            return res.status(200).json({
                ok: true,
                encontrado: true,
                permitido: false,
                status: agente.status,
                mensagem: agente.status === "pendente"
                    ? "Cadastro aguardando aprovação."
                    : "Cadastro bloqueado."
            });
        }

        return res.status(200).json({
            ok: true,
            encontrado: true,
            permitido: true,
            status: agente.status,
            nome: agente.nome,
            mensagem: "Parceiro encontrado."
        });

    } catch (erro) {

        console.error(
            "❌ ERRO /recuperacao/agentes/buscar:",
            erro.message
        );

        return res.status(500).json({
            ok: false,
            mensagem: "Erro ao consultar parceiro."
        });
    }
});




// =====================================================
// 2. GERAR CÓDIGO DE RECUPERAÇÃO
// POST /recuperacao/agentes/gerar-codigo
// =====================================================

app.post("/recuperacao/agentes/gerar-codigo", async (req, res) => {

    try {

        if (!validarSecretRecuperacao(req)) {
            return res.status(401).json({
                ok: false,
                mensagem: "Não autorizado."
            });
        }

        const email = String(req.body.email || "")
            .trim()
            .toLowerCase();

        if (!email) {
            return res.status(400).json({
                ok: false,
                mensagem: "Informe o e-mail."
            });
        }

        // ---------------------------------------------
        // CONFIRMAR AGENTE
        // ---------------------------------------------

        const agente = await db.collection("agentes").findOne({
            email,
            status: "ativo"
        });

        if (!agente) {
            return res.status(403).json({
                ok: false,
                mensagem: "Parceiro não encontrado ou sem autorização para recuperar a senha."
            });
        }

        const colecao = db.collection("recuperacao_agentes");

        const agora = new Date();

        // ---------------------------------------------
        // LIMITAR REENVIO A 60 SEGUNDOS
        // ---------------------------------------------

        const anterior = await colecao.findOne({
            email
        });

        if (
            anterior &&
            anterior.criadoEm &&
            new Date(anterior.criadoEm).getTime() >
                agora.getTime() - 60 * 1000
        ) {
            return res.status(429).json({
                ok: false,
                mensagem: "Aguarde 60 segundos antes de solicitar outro código."
            });
        }

        // ---------------------------------------------
        // GERAR CÓDIGO
        // ---------------------------------------------

        const codigo = randomBytes(4)
            .toString("hex")
            .toUpperCase();

        const codigoHash = gerarHashRecuperacao(codigo);

        const expiracao = new Date(
            agora.getTime() + 10 * 60 * 1000
        );

        const limpezaEm = new Date(
            agora.getTime() + 24 * 60 * 60 * 1000
        );

        const dadosRecuperacao = {
            email,
            codigoHash,
            expiracao,
            tentativas: 0,
            validado: false,
            tokenRedefinicaoHash: null,
            tokenExpiracao: null,
            utilizado: false,
            criadoEm: agora,
            limpezaEm
        };

        // ---------------------------------------------
        // ATUALIZAR OU CRIAR REGISTRO
        // ---------------------------------------------

        if (anterior) {

            const resultado = await colecao.updateOne(
                {
                    _id: anterior._id,
                    criadoEm: anterior.criadoEm
                },
                {
                    $set: dadosRecuperacao
                }
            );

            if (resultado.modifiedCount !== 1) {
                return res.status(429).json({
                    ok: false,
                    mensagem: "Não foi possível gerar o código. Tente novamente."
                });
            }

        } else {

            await colecao.insertOne(dadosRecuperacao);
        }

        // O CÓDIGO É DEVOLVIDO AO BACKEND WIX
        // PARA ENVIO PELO SEND EMAIL DA PÁGINA.

        return res.status(200).json({
            ok: true,
            codigo,
            mensagem: "Código gerado com sucesso."
        });

    } catch (erro) {

        console.error(
            "❌ ERRO /recuperacao/agentes/gerar-codigo:",
            erro.message
        );

        return res.status(500).json({
            ok: false,
            mensagem: "Erro ao gerar código de recuperação."
        });
    }
});


// =====================================================
// 3. VALIDAR CÓDIGO DE RECUPERAÇÃO
// POST /recuperacao/agentes/validar-codigo
// =====================================================

app.post("/recuperacao/agentes/validar-codigo", async (req, res) => {

    try {

        if (!validarSecretRecuperacao(req)) {
            return res.status(401).json({
                ok: false,
                mensagem: "Não autorizado."
            });
        }

        const email = String(req.body.email || "")
            .trim()
            .toLowerCase();

        const codigo = String(req.body.codigo || "")
            .trim()
            .toUpperCase();

        if (!email || !codigo) {
            return res.status(400).json({
                ok: false,
                mensagem: "Informe o e-mail e o código."
            });
        }

        if (!/^[A-F0-9]{8}$/.test(codigo)) {
            return res.status(400).json({
                ok: false,
                mensagem: "Código inválido."
            });
        }

        // ---------------------------------------------
        // CONFIRMAR QUE O AGENTE CONTINUA ATIVO
        // ---------------------------------------------

        const agente = await db.collection("agentes").findOne({
            email,
            status: "ativo"
        });

        if (!agente) {
            return res.status(403).json({
                ok: false,
                mensagem: "Parceiro sem autorização para recuperar a senha."
            });
        }

        const colecao = db.collection("recuperacao_agentes");

        const agora = new Date();

        const registro = await colecao.findOne({
            email
        });

        if (!registro) {
            return res.status(400).json({
                ok: false,
                mensagem: "Código inválido ou expirado."
            });
        }

        // ---------------------------------------------
        // VERIFICAR EXPIRAÇÃO E TENTATIVAS
        // ---------------------------------------------

        if (
            registro.validado === true ||
            registro.utilizado === true ||
            !registro.expiracao ||
            new Date(registro.expiracao) <= agora
        ) {
            return res.status(400).json({
                ok: false,
                mensagem: "Código inválido ou expirado."
            });
        }

        if ((registro.tentativas || 0) >= 5) {
            return res.status(429).json({
                ok: false,
                mensagem: "Limite de tentativas atingido. Solicite outro código."
            });
        }

        // ---------------------------------------------
        // COMPARAR HASH
        // ---------------------------------------------

        const codigoHashRecebido = gerarHashRecuperacao(codigo);

        const hashArmazenado = Buffer.from(
            registro.codigoHash || "",
            "hex"
        );

        const hashRecebido = Buffer.from(
            codigoHashRecebido,
            "hex"
        );

        const codigoCorreto =
            hashArmazenado.length === hashRecebido.length &&
            timingSafeEqual(hashArmazenado, hashRecebido);

        if (!codigoCorreto) {

            await colecao.updateOne(
                {
                    _id: registro._id,
                    validado: false,
                    tentativas: { $lt: 5 }
                },
                {
                    $inc: {
                        tentativas: 1
                    }
                }
            );

            return res.status(400).json({
                ok: false,
                mensagem: "Código incorreto."
            });
        }

        // ---------------------------------------------
        // GERAR TOKEN TEMPORÁRIO
        // ---------------------------------------------

        const tokenRedefinicao = randomBytes(32).toString("hex");

        const tokenRedefinicaoHash = gerarHashRecuperacao(
            tokenRedefinicao
        );

        const tokenExpiracao = new Date(
            agora.getTime() + 10 * 60 * 1000
        );

        // ---------------------------------------------
        // MARCAR CÓDIGO COMO VALIDADO
        // ---------------------------------------------

        const resultado = await colecao.updateOne(
            {
                _id: registro._id,
                codigoHash: codigoHashRecebido,
                validado: false,
                utilizado: false,
                expiracao: { $gt: agora },
                tentativas: { $lt: 5 }
            },
            {
                $set: {
                    validado: true,
                    tokenRedefinicaoHash,
                    tokenExpiracao,
                    validadoEm: agora
                }
            }
        );

        if (resultado.modifiedCount !== 1) {
            return res.status(400).json({
                ok: false,
                mensagem: "Código inválido ou expirado."
            });
        }

        return res.status(200).json({
            ok: true,
            sucesso: true,
            tokenRedefinicao,
            mensagem: "Código validado com sucesso."
        });

    } catch (erro) {

        console.error(
            "❌ ERRO /recuperacao/agentes/validar-codigo:",
            erro.message
        );

        return res.status(500).json({
            ok: false,
            mensagem: "Erro ao validar código."
        });
    }
});


// =====================================================
// 4. REDEFINIR SENHA DO AGENTE
// POST /recuperacao/agentes/redefinir-senha
// =====================================================

app.post("/recuperacao/agentes/redefinir-senha", async (req, res) => {

    try {

        if (!validarSecretRecuperacao(req)) {
            return res.status(401).json({
                ok: false,
                mensagem: "Não autorizado."
            });
        }

        const email = String(req.body.email || "")
            .trim()
            .toLowerCase();

        const novaSenha = String(req.body.novaSenha || "");

        const token = String(req.body.token || "").trim();

        if (!email || !novaSenha || !token) {
            return res.status(400).json({
                sucesso: false,
                mensagem: "Dados obrigatórios não informados."
            });
        }

        if (novaSenha.length < 8) {
            return res.status(400).json({
                sucesso: false,
                mensagem: "A senha deve possuir pelo menos 8 caracteres."
            });
        }

        // ---------------------------------------------
        // CONFIRMAR AGENTE PELO STATUS
        // ---------------------------------------------

        const agente = await db.collection("agentes").findOne({
            email,
            status: "ativo"
        });

        if (!agente) {
            return res.status(403).json({
                sucesso: false,
                mensagem: "Parceiro sem autorização para redefinir a senha."
            });
        }

        // ---------------------------------------------
        // GERAR HASH DO TOKEN
        // ---------------------------------------------

        const tokenHash = gerarHashRecuperacao(token);

        const agora = new Date();

        const colecao = db.collection("recuperacao_agentes");

        // ---------------------------------------------
        // CONSUMIR AUTORIZAÇÃO
        // ---------------------------------------------

        const autorizacao = await colecao.updateOne(
            {
                email,
                validado: true,
                tokenRedefinicaoHash: tokenHash,
                tokenExpiracao: { $gt: agora },
                utilizado: false
            },
            {
                $set: {
                    utilizado: true,
                    utilizadoEm: agora
                }
            }
        );

        if (autorizacao.modifiedCount !== 1) {
            return res.status(403).json({
                sucesso: false,
                mensagem: "Autorização inválida ou expirada. Solicite um novo código."
            });
        }

        // ---------------------------------------------
        // GERAR HASH DA NOVA SENHA
        // ---------------------------------------------

        const senhaHash = await bcrypt.hash(novaSenha, 12);

        // ---------------------------------------------
        // ATUALIZAR SOMENTE AGENTE COM STATUS ATIVO
        // ---------------------------------------------

        const resultado = await db.collection("agentes").updateOne(
            {
                _id: agente._id,
                status: "ativo"
            },
            {
                $set: {
                    senha: senhaHash,
                    atualizadoEm: new Date()
                }
            }
        );

        if (resultado.matchedCount !== 1) {
            return res.status(403).json({
                sucesso: false,
                mensagem: "Não foi possível atualizar a senha. Verifique a situação do cadastro."
            });
        }

        // INVALIDAR TODAS AS SESSÕES ANTERIORES

await db.collection("sessoes_agentes").updateMany(
    {
        agente_id: agente._id,
        revogado: false
    },
    {
        $set: {
            revogado: true,
            revogadoEm: new Date()
        }
    }
);

        console.log("✅ SENHA DO AGENTE ATUALIZADA.");

        return res.status(200).json({
            ok: true,
            sucesso: true,
            mensagem: "Senha redefinida com sucesso!"
        });

    } catch (erro) {

        console.error(
            "❌ ERRO /recuperacao/agentes/redefinir-senha:",
            erro.message
        );

        return res.status(500).json({
            sucesso: false,
            mensagem: "Erro interno ao redefinir senha."
        });
    }
});



// =====================================================
// CONSULTAR DADOS DO AGENTE AUTENTICADO
// POST /agentes/consultar-id
// =====================================================

app.post("/agentes/consultar-id", async (req, res) => {

    try {

        // 1. AUTENTICAR WIX -> RENDER

        if (!validarSecretAgentes(req)) {
            return res.status(401).json({
                ok: false,
                mensagem: "Não autorizado."
            });
        }

        const db = req.app.locals.db;

        const agenteId = String(req.body?.agente_id || "").trim();
        const token = String(req.body?.token || "").trim();

        // 2. VALIDAR SESSÃO DO AGENTE

        const agente = await validarSessaoAgente(
            db,
            agenteId,
            token
        );

        if (!agente) {
            return res.status(401).json({
                ok: false,
                mensagem: "Sessão inválida ou expirada. Faça login novamente."
            });
        }

        // 3. RETORNAR SOMENTE DADOS CADASTRAIS

        return res.json({

            ok: true,

            agente: {
                agente_id: agente._id,
                nome: agente.nome,
                documento: agente.documento,
                creci: agente.creci || "",
                estado: agente.estado || "",
                cep: agente.cep || "",
                logradouro: agente.logradouro || "",
                numero: agente.numero || "",
                complemento: agente.complemento || "",
                bairro: agente.bairro || "",
                municipio: agente.municipio || "",
                uf: agente.uf || "",
                email: agente.email || "",
                fone1: agente.fone1 || "",
                fone2: agente.fone2 || ""
            },

            mensagem: "Dados do agente consultados com sucesso."

        });

    } catch (erro) {

        console.error("ERRO CONSULTAR AGENTE:", erro.message);

        return res.status(500).json({
            ok: false,
            mensagem: "Erro ao consultar dados do agente."
        });

    }

});




 // =====================================================
// ATUALIZAR DADOS CADASTRAIS DO AGENTE
// POST /agentes/atualizar-dados
// =====================================================

app.post("/agentes/atualizar-dados", async (req, res) => {

    try {

        // ---------------------------------------------
        // 1. AUTENTICAR WIX -> RENDER
        // ---------------------------------------------

        if (!validarSecretAgentes(req)) {

            return res.status(401).json({
                ok: false,
                mensagem: "Não autorizado."
            });

        }

        const db = req.app.locals.db;

        const agenteId = String(
            req.body?.agente_id || ""
        ).trim();

        const token = String(
            req.body?.token || ""
        ).trim();

        const dadosRecebidos = req.body?.dados || {};

        if (!agenteId || !token) {

            return res.status(400).json({
                ok: false,
                mensagem: "Identificação ou sessão não informada."
            });

        }

        // ---------------------------------------------
        // 2. VALIDAR SESSÃO
        // ---------------------------------------------

        const agente = await validarSessaoAgente(
            db,
            agenteId,
            token
        );

        if (!agente) {

            return res.status(401).json({
                ok: false,
                mensagem: "Sessão inválida ou expirada. Faça login novamente."
            });

        }

        // ---------------------------------------------
        // 3. VALIDAR STATUS
        // ---------------------------------------------

        if (!["ativo", "pendente"].includes(agente.status)) {

            return res.status(403).json({
                ok: false,
                mensagem: "Seu cadastro não permite atualizações."
            });

        }

        // ---------------------------------------------
        // 4. NORMALIZAR CAMPOS AUTORIZADOS
        // ---------------------------------------------

        const cep = limparDocumentoAgente(
            dadosRecebidos.cep
        );

        const logradouro = String(
            dadosRecebidos.logradouro || ""
        ).trim();

        const numero = String(
            dadosRecebidos.numero || ""
        ).trim();

        const complemento = String(
            dadosRecebidos.complemento || ""
        ).trim();

        const bairro = String(
            dadosRecebidos.bairro || ""
        ).trim();

        const municipio = String(
            dadosRecebidos.municipio || ""
        ).trim();

        const uf = String(
            dadosRecebidos.uf || ""
        ).trim().toUpperCase();

        const email = normalizarEmailAgente(
            dadosRecebidos.email
        );

        const fone1 = limparDocumentoAgente(
            dadosRecebidos.fone1
        );

        const fone2 = limparDocumentoAgente(
            dadosRecebidos.fone2
        );

        // ---------------------------------------------
        // 5. VALIDAR CAMPOS OBRIGATÓRIOS
        // ---------------------------------------------

        if (!email || !cep || !fone1) {

            return res.status(400).json({
                ok: false,
                mensagem: "CEP, e-mail e telefone principal são obrigatórios."
            });

        }

        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {

            return res.status(400).json({
                ok: false,
                mensagem: "E-mail inválido."
            });

        }

        if (cep.length !== 8) {

            return res.status(400).json({
                ok: false,
                mensagem: "CEP inválido."
            });

        }

        // ---------------------------------------------
// VALIDAR TELEFONES COM CÓDIGO DO BRASIL
// ---------------------------------------------

if (!/^55\d{10,11}$/.test(fone1)) {

    return res.status(400).json({
        ok: false,
        mensagem: "Telefone principal inválido. Informe o código 55, DDD e telefone."
    });

}

if (fone2 && !/^55\d{10,11}$/.test(fone2)) {

    return res.status(400).json({
        ok: false,
        mensagem: "Telefone secundário inválido."
    });

}

        if (uf && !/^[A-Z]{2}$/.test(uf)) {

            return res.status(400).json({
                ok: false,
                mensagem: "UF inválida."
            });

        }

        // ---------------------------------------------
        // 6. VERIFICAR E-MAIL DE OUTRO AGENTE
        // ---------------------------------------------

        const emailExistente = await db
            .collection("agentes")
            .findOne({
                email,
                _id: { $ne: agenteId }
            });

        if (emailExistente) {

            return res.status(409).json({
                ok: false,
                mensagem: "Este e-mail já está cadastrado para outro agente."
            });

        }

        // ---------------------------------------------
        // 7. MONTAR ATUALIZAÇÃO
        // ---------------------------------------------

        const dadosAtualizacao = {

            cep,
            logradouro,
            numero,
            complemento,
            bairro,
            municipio,
            uf,
            email,
            fone1,
            fone2,

            atualizadoEm: new Date()

        };

        // ---------------------------------------------
        // 8. ATUALIZAR AGENTE AUTENTICADO
        // ---------------------------------------------

        const resultado = await db
            .collection("agentes")
            .updateOne(
                {
                    _id: agenteId,
                    status: { $in: ["ativo", "pendente"] }
                },
                {
                    $set: dadosAtualizacao
                }
            );

        if (resultado.matchedCount !== 1) {

            return res.status(404).json({
                ok: false,
                mensagem: "Agente não encontrado ou sem autorização."
            });

        }

        // ---------------------------------------------
        // 9. RETORNAR SUCESSO
        // ---------------------------------------------

        console.log("✅ DADOS DO AGENTE ATUALIZADOS:", {
            agente_id: agenteId,
            email: email,
            status: agente.status
        });

        return res.json({

            ok: true,

            mensagem: "Dados cadastrais atualizados com sucesso."

        });

    } catch (erro) {

        // ---------------------------------------------
        // 10. TRATAR E-MAIL DUPLICADO
        // ---------------------------------------------

        if (erro.code === 11000) {

            return res.status(409).json({
                ok: false,
                mensagem: "Este e-mail já está cadastrado para outro agente."
            });

        }

        console.error(
            "❌ ERRO ATUALIZAR AGENTE:",
            erro
        );

        return res.status(500).json({
            ok: false,
            mensagem: "Erro ao atualizar dados cadastrais."
        });

    }

});




// =====================================================
// INICIAR RECUPERAÇÃO DE SENHA
// POST /recuperacao/iniciar
// =====================================================

app.post("/recuperacao/iniciar", async (req, res) => {

    try {

        // ---------------------------------------------
        // 1. AUTENTICAÇÃO WIX -> RENDER
        // ---------------------------------------------

        if (!validarSecretRecuperacao(req)) {
            return res.status(401).json({
                ok: false,
                mensagem: "Não autorizado."
            });
        }

        // ---------------------------------------------
        // 2. DADOS RECEBIDOS
        // ---------------------------------------------

        const email = String(req.body.email || "")
            .trim()
            .toLowerCase();

        const cliente_id = String(req.body.cliente_id || "")
            .trim();

        const codigo = String(req.body.codigo || "")
            .trim()
            .toUpperCase();

        if (!email || !cliente_id || !codigo) {
            return res.status(400).json({
                ok: false,
                mensagem: "Dados obrigatórios não informados."
            });
        }

        if (!/^[A-Z0-9]{6,12}$/.test(codigo)) {
            return res.status(400).json({
                ok: false,
                mensagem: "Código inválido."
            });
        }

        // ---------------------------------------------
        // 3. CONFIRMAR USUÁRIO
        // ---------------------------------------------

        const usuario = await db.collection("users").findOne({
            email,
            cliente_id
        });

        if (!usuario) {
            return res.status(404).json({
                ok: false,
                mensagem: "Usuário não encontrado."
            });
        }

        // ---------------------------------------------
        // 4. GERAR HASH DO CÓDIGO
        // ---------------------------------------------

        const codigoHash = gerarHashRecuperacao(codigo);

        const agora = new Date();

        const expiracao = new Date(
            agora.getTime() + 10 * 60 * 1000
        );

        const limiteReenvio = new Date(
            agora.getTime() - 60 * 1000
        );

        const colecao = db.collection("recuperacao_senhas");

        // ---------------------------------------------
        // 5. VERIFICAR RECUPERAÇÃO ANTERIOR
        // ---------------------------------------------

        const anterior = await colecao.findOne({
            email,
            cliente_id
        });

        const dadosRecuperacao = {
            email,
            cliente_id,
            codigoHash,
            expiracao,
            tentativas: 0,
            validado: false,
            tokenRedefinicaoHash: null,
            tokenExpiracao: null,
            utilizado: false,
            criadoEm: agora
        };

        // ---------------------------------------------
        // 6. ATUALIZAR OU CRIAR REGISTRO
        // ---------------------------------------------

        if (anterior) {

            // Impede novo envio antes de 60 segundos
            if (
                anterior.criadoEm &&
                new Date(anterior.criadoEm) > limiteReenvio
            ) {
                return res.status(429).json({
                    ok: false,
                    mensagem: "Aguarde antes de solicitar outro código."
                });
            }

            const resultado = await colecao.updateOne(
                {
                    _id: anterior._id,
                    criadoEm: anterior.criadoEm
                },
                {
                    $set: dadosRecuperacao
                }
            );

            if (resultado.modifiedCount !== 1) {
                return res.status(429).json({
                    ok: false,
                    mensagem: "Não foi possível iniciar a recuperação. Tente novamente."
                });
            }

        } else {

            await colecao.insertOne(dadosRecuperacao);
        }

        // ---------------------------------------------
        // 7. SUCESSO
        // ---------------------------------------------

        return res.status(200).json({
            ok: true,
            mensagem: "Código de recuperação registrado."
        });

    } catch (erro) {

        if (erro.code === 11000) {
            return res.status(429).json({
                ok: false,
                mensagem: "Já existe uma solicitação de recuperação. Aguarde antes de tentar novamente."
            });
        }

        console.error(
            "❌ ERRO /recuperacao/iniciar:",
            erro.message
        );

        return res.status(500).json({
            ok: false,
            mensagem: "Erro ao iniciar recuperação de senha."
        });
    }
});

// =====================================================
// VALIDAR CÓDIGO DE RECUPERAÇÃO
// POST /recuperacao/validar
// =====================================================

app.post("/recuperacao/validar", async (req, res) => {

    try {

        // ---------------------------------------------
        // 1. AUTENTICAÇÃO WIX -> RENDER
        // ---------------------------------------------

        if (!validarSecretRecuperacao(req)) {
            return res.status(401).json({
                ok: false,
                mensagem: "Não autorizado."
            });
        }

        // ---------------------------------------------
        // 2. DADOS RECEBIDOS
        // ---------------------------------------------

        const email = String(req.body.email || "")
            .trim()
            .toLowerCase();

        const cliente_id = String(req.body.cliente_id || "")
            .trim();

        const codigo = String(req.body.codigo || "")
            .trim()
            .toUpperCase();

        if (!email || !cliente_id || !codigo) {
            return res.status(400).json({
                ok: false,
                mensagem: "Informe o e-mail, cliente e código."
            });
        }

        if (!/^[A-Z0-9]{6,12}$/.test(codigo)) {
            return res.status(400).json({
                ok: false,
                mensagem: "Código inválido."
            });
        }

        // ---------------------------------------------
        // 3. LOCALIZAR SOLICITAÇÃO
        // ---------------------------------------------

        const colecao = db.collection("recuperacao_senhas");

        const agora = new Date();

        const registro = await colecao.findOne({
            email,
            cliente_id
        });

        if (!registro) {
            return res.status(400).json({
                ok: false,
                mensagem: "Código inválido ou expirado."
            });
        }

        // ---------------------------------------------
        // 4. VERIFICAR VALIDADE E TENTATIVAS
        // ---------------------------------------------

        if (
            registro.validado === true ||
            registro.utilizado === true ||
            !registro.expiracao ||
            new Date(registro.expiracao) <= agora
        ) {
            return res.status(400).json({
                ok: false,
                mensagem: "Código inválido ou expirado."
            });
        }

        if ((registro.tentativas || 0) >= 5) {
            return res.status(429).json({
                ok: false,
                mensagem: "Limite de tentativas atingido. Solicite um novo código."
            });
        }

        // ---------------------------------------------
        // 5. COMPARAR HASH DO CÓDIGO
        // ---------------------------------------------

        const codigoHashRecebido = gerarHashRecuperacao(codigo);

        const hashArmazenado = Buffer.from(
            registro.codigoHash || "",
            "hex"
        );

        const hashRecebido = Buffer.from(
            codigoHashRecebido,
            "hex"
        );

        const codigoCorreto =
            hashArmazenado.length === hashRecebido.length &&
            timingSafeEqual(hashArmazenado, hashRecebido);

        // ---------------------------------------------
        // 6. CÓDIGO INCORRETO
        // ---------------------------------------------

        if (!codigoCorreto) {

            await colecao.updateOne(
                {
                    _id: registro._id,
                    validado: false,
                    tentativas: { $lt: 5 }
                },
                {
                    $inc: {
                        tentativas: 1
                    }
                }
            );

            return res.status(400).json({
                ok: false,
                mensagem: "Código incorreto."
            });
        }

        // ---------------------------------------------
        // 7. GERAR TOKEN TEMPORÁRIO
        // ---------------------------------------------

        const tokenRedefinicao = randomBytes(32).toString("hex");

        const tokenRedefinicaoHash = gerarHashRecuperacao(
            tokenRedefinicao
        );

        const tokenExpiracao = new Date(
            agora.getTime() + 10 * 60 * 1000
        );

        // ---------------------------------------------
        // 8. MARCAR CÓDIGO COMO VALIDADO
        // ---------------------------------------------

        const resultado = await colecao.updateOne(
            {
                _id: registro._id,
                codigoHash: codigoHashRecebido,
                validado: false,
                utilizado: false,
                expiracao: { $gt: agora },
                tentativas: { $lt: 5 }
            },
            {
                $set: {
                    validado: true,
                    tokenRedefinicaoHash,
                    tokenExpiracao,
                    validadoEm: agora
                }
            }
        );

        if (resultado.modifiedCount !== 1) {
            return res.status(400).json({
                ok: false,
                mensagem: "Código inválido ou expirado."
            });
        }

        // ---------------------------------------------
        // 9. DEVOLVER TOKEN AO BACKEND WIX
        // ---------------------------------------------

        return res.status(200).json({
            ok: true,
            mensagem: "Código validado com sucesso.",
            tokenRedefinicao
        });

    } catch (erro) {

        console.error(
            "❌ ERRO /recuperacao/validar:",
            erro.message
        );

        return res.status(500).json({
            ok: false,
            mensagem: "Erro ao validar código."
        });
    }
});


// ======================= COTAÇÕES =======================

// POST - Salvar cotação do dólar
app.post("/cotacoes", async (req, res) => {
  try {
    const { data, valor } = req.body;

    if (!data || !valor) {
      return res.status(400).json({ erro: "Campos obrigatórios: data e valor" });
    }

    // Verifica se já existe para evitar duplicidade
    const existente = await db.collection("cotacoes").findOne({ data });

    if (existente) {
      return res.json({
        mensagem: "Cotação já registrada para esta data",
        cotacao: existente
      });
    }

    const nova = {
      data,
      valor,
      criadoEm: new Date()
    };

    const resultado = await db.collection("cotacoes").insertOne(nova);

    res.json({
      sucesso: true,
      mensagem: "Cotação salva com sucesso",
      _id: resultado.insertedId
    });

  } catch (err) {
    console.error("❌ Erro ao salvar cotação:", err);
    res.status(500).json({ erro: "Erro ao salvar cotação" });
  }
});

// GET - Última cotação
app.get("/cotacoes/ultima", async (req, res) => {
  try {
    const ultima = await db.collection("cotacoes")
      .find()
      .sort({ data: -1 })
      .limit(1)
      .toArray();

    if (!ultima || ultima.length === 0) {
      return res.status(404).json({ erro: "Nenhuma cotação encontrada" });
    }

    res.json(ultima[0]);

  } catch (err) {
    console.error("Erro ao buscar última cotação:", err);
    res.status(500).json({ erro: "Erro ao buscar última cotação" });
  }
});


// ======================= PROPRIETÁRIOS COM SEGURANÇA =======================

// GET - Listar proprietários APENAS do cliente
app.get("/proprietarios", async (req, res) => {
  try {
    const { cliente_id } = req.query;
    
    if (!cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório na query" });
    }
    
    const proprietarios = await db.collection("proprietarios")
      .find({ cliente_id: cliente_id }) // ✅ Filtra por cliente
      .toArray();
      
    res.json(proprietarios);
  } catch (err) {
    console.error("Erro ao buscar proprietarios:", err);
    res.status(500).json({ erro: "Erro ao buscar proprietarios" });
  }
});

// GET proprietarios local v2
app.get("/api-v2/proprietarios-local/:documento", async (req, res) => {

    try {

        const documento =
            req.params.documento.trim()
    		.replace(/[^a-zA-Z0-9]/g, "")
    		.toUpperCase();

        const { cliente_id } = req.query;

        const prop =
            await db.collection("proprietarios").findOne({
                documento,
                cliente_id
            });

        if (!prop) {
            return res.json({
                found: false
            });
        }

        return res.json({
            found: true,
            source: "proprietario_local",
            data: prop
        });

    } catch (err) {

        console.error(err);

        res.status(500).json({
            found: false
        });
    }
});

//GET proprietarios v2
app.get("/api-v2/proprietarios/:documento", async (req, res) => {

    try {

        const documento = req.params.documento.trim()
    		.replace(/[^a-zA-Z0-9]/g, "")
    		.toUpperCase();
        const { cliente_id } = req.query;

        const prop = await db.collection("proprietarios").findOne({
            documento,
            cliente_id
        });

        return res.json({
            found: !!prop,
            source: "proprietario_local",
            data: prop || null
        });

    } catch (err) {
        console.error(err);
        res.status(500).json({ found: false });
    }
});

// GET - Buscar proprietário por documento COM verificação de cliente
app.get("/proprietarios/documento/:documento", async (req, res) => {
  try {
    const documento = req.params.documento;
    const { cliente_id } = req.query;
    
    console.log("🔍 Buscando proprietário por documento:", documento, "cliente_id:", cliente_id);
    
    if (!cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório na query" });
    }
    
    if (!documento) {
      return res.status(400).json({ erro: "Documento é obrigatório" });
    }

    // ✅ Busca pelo documento (CPF/CNPJ) E verifica se pertence ao cliente
    const proprietario = await db.collection("proprietarios").findOne({ 
      documento: documento,
      cliente_id: cliente_id // ✅ Só retorna se pertencer ao cliente
    });
    
    if (!proprietario) {
      return res.status(404).json({ erro: "Proprietário não encontrado" });
    }
    
    console.log("✅ Usuário encontrado:", proprietario.nome);
    res.json(proprietario);
    
  } catch (err) {
    console.error("Erro ao buscar proprietário por documento:", err);
    res.status(500).json({ erro: "Erro ao buscar proprietário" });
  }
});

// LISTAR PROPRIETÁRIOS BLOQUEADOS POR CLIENTE
app.get("/proprietarios/bloqueados", async (req, res) => {
  try {
    const { cliente_id } = req.query;

    if (!cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório" });
    }

    const proprietarios = await db
      .collection("proprietarios")
      .find({
        cliente_id: cliente_id.trim(),
        situacao: "bloqueado"
      })
      .sort({ razao: 1 })
      .toArray();

    return res.json(proprietarios);

  } catch (err) {
    console.error("Erro ao listar proprietários bloqueados:", err);
    return res.status(500).json({ erro: "Erro ao listar proprietários bloqueados" });
  }
});

// LISTAR PROPRIETÁRIOS ATIVOS (PARA DROPDOWN)
app.get("/proprietarios/ativos", async (req, res) => {
  try {
    const { cliente_id } = req.query;

    if (!cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório" });
    }

    const proprietarios = await db.collection("proprietarios")
      .find(
        {
          cliente_id: cliente_id.trim(),
          situacao: { $ne: "bloqueado" },       // 🚫 exclui bloqueados
          status_vinculo: { $ne: "encerrado" }  // 🚫 exclui encerrados
        },
        {
          projection: {
            _id: 1,
            razao: 1
          }
        }
      )
      .sort({ razao: 1 })
      .toArray();

    res.json(proprietarios);

  } catch (err) {
    console.error("Erro ao listar proprietários ativos:", err);
    res.status(500).json({ erro: "Erro ao listar proprietários ativos" });
  }
});


// GET - Buscar proprietário por CPF do responsável COM verificação de cliente
app.get("/proprietarios/responsavel/:cpfresp", async (req, res) => {
  try {
    const cpfresp = req.params.cpfresp;
    const { cliente_id } = req.query;
    
    if (!cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório na query" });
    }
    
    const proprietario = await db.collection("proprietarios").findOne({ 
      cpfresp: cpfresp,
      cliente_id: cliente_id // ✅ Só retorna se pertencer ao cliente
    });
    
    if (!proprietario) {
      return res.status(404).json({ erro: "Proprietário não encontrado para este CPF de responsável" });
    }
    
    res.json(proprietario);
  } catch (err) {
    res.status(500).json({ erro: "Erro ao buscar proprietário por responsável" });
  }
});



// ⛔ BLOQUEAR PROPRIETÁRIO + PROPRIEDADES (COM HISTÓRICO)
app.patch("/proprietarios/bloquear", async (req, res) => {
  try {
    const { cliente_id, dados_bloqueio, nome } = req.body;

    console.log("⛔ Bloqueio avançado:", {
      cliente_id,
      proprietario_id: dados_bloqueio?._id,
      usuario: nome
    });

    // ✅ Validações
    if (!cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório" });
    }

    if (!dados_bloqueio || !dados_bloqueio._id) {
      return res.status(400).json({ erro: "dados_bloqueio inválidos" });
    }

    const proprietario_id = String(dados_bloqueio._id).trim();
    const agora = new Date();

    /* 1️⃣ BLOQUEIA O PROPRIETÁRIO (APLICANDO CAMPOS REAIS) */
    const resultProp = await db.collection("proprietarios").updateOne(
      {
        _id: proprietario_id,
        cliente_id: String(cliente_id).trim()
      },
      {
        $set: {
          status_vinculo: dados_bloqueio.status_vinculo || "bloqueado",
          motivo_bloqueio: dados_bloqueio.motivo_bloqueio || null,
          data_inicio_exclusao: agora,
          prazo_confirmacao: dados_bloqueio.prazo_confirmacao ?? 0,
          bloqueio_assinatura_gestor: !!dados_bloqueio.bloqueio_assinatura_gestor,
          plataforma_arbitro_ativo: true,
          novo_gestor_indicado: dados_bloqueio.novo_gestor_indicado || null,
          data_encerramento: null,
          situacao: "bloqueado",
          atualizadoEm: agora
        }
      }
    );

    if (resultProp.matchedCount === 0) {
      return res.status(404).json({ erro: "Proprietário não encontrado" });
    }

    /* 2️⃣ BLOQUEIA TODAS AS PROPRIEDADES DO PROPRIETÁRIO */
    const resultProps = await db.collection("propriedades").updateMany(
      {
        proprietario_id,
        cliente_id: String(cliente_id).trim()
      },
      {
        $set: {
          status: "bloqueado",
          motivo_bloqueio: dados_bloqueio.motivo_bloqueio || null,
          usuario_bloqueio: nome || null,
          atualizadoEm: agora
        }
      }
    );


///////////////////////////////////////////
    /* 3️⃣ REGISTRA HISTÓRICO */
    await db.collection("proprietarios_historico").insertOne({
      proprietario_id,
      cliente_id: String(cliente_id).trim(),
      acao: "bloqueio",
      motivo: dados_bloqueio.motivo_bloqueio || null,
      usuario: nome || null,
      data: agora,
      propriedades_afetadas: resultProps.modifiedCount
    });

    return res.json({
      sucesso: true,
      proprietario_id,
      propriedadesBloqueadas: resultProps.modifiedCount
    });

  } catch (err) {
    console.error("💥 Erro no bloqueio avançado:", err);
    return res.status(500).json({ erro: err.message });
  }
});

// 🔓 DESBLOQUEAR PROPRIETÁRIO + PROPRIEDADES (COM HISTÓRICO)
app.patch("/proprietarios/:id/desbloquear", async (req, res) => {
  try {
    const { id } = req.params;
    const { cliente_id, dados_desbloqueio, nome } = req.body;

    if (!cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório" });
    }

    const proprietario_id = String(id).trim();
    const agora = new Date();

    /* 1️⃣ DESBLOQUEIA O PROPRIETÁRIO (LIMPA BLOQUEIO) */
    const resultProp = await db.collection("proprietarios").updateOne(
      {
        _id: proprietario_id,
        cliente_id: String(cliente_id).trim()
      },
      {
        $set: {
          status_vinculo: "ativo",
          situacao: "ativo",
          motivo_bloqueio: null,
          data_inicio_exclusao: null,
          prazo_confirmacao: null,
          bloqueio_assinatura_gestor: false,
          plataforma_arbitro_ativo: true,
          novo_gestor_indicado: null,
          data_encerramento: agora,
          atualizadoEm: agora
        }
      }
    );

    if (resultProp.matchedCount === 0) {
      return res.status(404).json({ erro: "Proprietário não encontrado" });
    }

    /* 2️⃣ REATIVA TODAS AS PROPRIEDADES */
    const resultProps = await db.collection("propriedades").updateMany(
      {
        proprietario_id,
        cliente_id: String(cliente_id).trim()
      },
      {
        $set: {
          status: "ativo",
          motivo_bloqueio: null,
          usuario_bloqueio: null,
          atualizadoEm: agora
        }
      }
    );

    /* 3️⃣ HISTÓRICO */
    await db.collection("proprietarios_historico").insertOne({
      proprietario_id,
      cliente_id: String(cliente_id).trim(),
      acao: "desbloqueio",
      motivo: dados_desbloqueio?.motivo || "Ação do usuário",
      usuario: nome || null,
      data: agora,
      propriedades_afetadas: resultProps.modifiedCount
    });

    return res.json({
      sucesso: true,
      propriedades_reabilitadas: resultProps.modifiedCount
    });

  } catch (err) {
    console.error("💥 Erro ao desbloquear proprietário:", err);
    return res.status(500).json({ erro: err.message });
  }
});



// GET - Buscar proprietário por ID COM verificação de cliente
app.get("/proprietarios/:id", async (req, res) => {
  try {
    const id = req.params.id;
    const { cliente_id } = req.query;
    
    if (!cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório na query" });
    }
    
    const proprietario = await db.collection("proprietarios").findOne({ 
      _id: id,
      cliente_id: cliente_id // ✅ Só retorna se pertencer ao cliente
    });
    
    if (!proprietario) {
      return res.status(404).json({ erro: "Proprietário não encontrado" });
    }
    
    res.json(proprietario);
  } catch (err) {
    res.status(500).json({ erro: "Erro ao buscar proprietário" });
  }
});



// GET - Buscar proprietários ATIVOS por CPF do responsável
app.get("/proprietarios/ativos-por-responsavel/:cpfresp", async (req, res) => {
  try {
    const { cpfresp } = req.params;
    const { cliente_id } = req.query;

    if (!cliente_id) {
      return res.status(400).json({
        erro: "cliente_id é obrigatório na query"
      });
    }

    // 🔍 Busca SOMENTE ativos
    const proprietarios = await db.collection("proprietarios")
      .find({
        cpfresp: cpfresp,
        cliente_id: cliente_id,
        situacao: "ativo" // ✅ filtro principal
      })
      .toArray();

    // 🔹 CASO 0 — nenhum ativo
    if (!proprietarios || proprietarios.length === 0) {
      return res.json({
        quantidade: 0
      });
    }

    // 🔹 CASO 1 — retorna JSON completo
    if (proprietarios.length === 1) {
      return res.json({
        quantidade: 1,
        proprietario: proprietarios[0]
      });
    }

    // 🔹 CASO > 1 — retorna lista resumida (dropdown)
    const listaDropdown = proprietarios.map(p => ({
      _id: p._id,
      razao: p.razao
    }));

    return res.json({
      quantidade: proprietarios.length,
      proprietarios: listaDropdown
    });

  } catch (err) {
    console.error("Erro ao buscar proprietários ativos por responsável:", err);
    return res.status(500).json({
      erro: "Erro ao buscar proprietários ativos por responsável"
    });
  }
});



// GET - Buscar proprietários BLOQUEADOS por CPF do responsável
app.get("/proprietarios/bloqueados-por-responsavel/:cpfresp", async (req, res) => {
  try {
    const { cpfresp } = req.params;
    const { cliente_id } = req.query;

    if (!cliente_id) {
      return res.status(400).json({
        erro: "cliente_id é obrigatório na query"
      });
    }

    // 🔍 Busca TODOS os bloqueados (sem project)
    const lista = await db.collection("proprietarios")
      .find({
        cpfresp,
        cliente_id,
        situacao: "bloqueado"
      })
      .toArray();

    // 🔹 CASO 0
    if (!lista || lista.length === 0) {
      return res.json({ quantidade: 0 });
    }

    // 🔹 CASO 1 → retorna JSON COMPLETO
    if (lista.length === 1) {
      return res.json({
        quantidade: 1,
        proprietario: lista[0]
      });
    }

    // 🔹 CASO > 1 → monta dropdown resumido
    const proprietarios = lista.map(p => ({
      _id: p._id,
      razao: p.razao
    }));

    return res.json({
      quantidade: proprietarios.length,
      proprietarios
    });

  } catch (err) {
    console.error("Erro ao buscar proprietários bloqueados por responsável:", err);
    return res.status(500).json({
      erro: "Erro ao buscar proprietários bloqueados por responsável"
    });
  }
});


// POST - Criar novo proprietário COM cliente_id
app.post("/proprietarios", async (req, res) => {
  try {
    const dados = req.body;
    
    // ✅ Validação obrigatória
    if (!dados.cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório no body" });
    }
    
    // ✅ Verifica se já existe no MESMO cliente
    if (dados.documento) {
      const existente = await db.collection("proprietarios").findOne({
        documento: dados.documento,
        cliente_id: dados.cliente_id
      });
      
      if (existente) {
        return res.status(400).json({ 
          erro: "Proprietário já cadastrado para este cliente" 
        });
      }
    }
    
    dados.criadoEm = new Date();
    dados.atualizadoEm = new Date();
    
    const resultado = await db.collection("proprietarios").insertOne(dados);
    
    res.json({ 
      sucesso: true, 
      _id: resultado.insertedId,
      mensagem: "Proprietário criado com sucesso"
    });
    
  } catch (err) {
    res.status(500).json({ erro: "Erro ao criar proprietário" });
  }
});


// PUT - Atualizar proprietário COM verificação de cliente
app.put("/proprietarios/:id", async (req, res) => {
  try {
    const id = req.params.id;
    const dados = req.body;
    const { cliente_id } = req.query;
    
    if (!cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório na query" });
    }
    
    // Remove campos que não devem ser atualizados
    const { _id, cliente_id: bodyClienteId, criadoEm, ...camposParaAtualizar } = dados;
    
    camposParaAtualizar.atualizadoEm = new Date();
    
    const resultado = await db.collection("proprietarios").updateOne(
      { 
        _id: id,
        cliente_id: cliente_id // ✅ Só atualiza se pertencer ao cliente
      },
      { $set: camposParaAtualizar }
    );
    
    if (resultado.matchedCount === 0) {
      return res.status(404).json({ erro: "Proprietário não encontrado" });
    }
    
    res.json({ 
      sucesso: true, 
      mensagem: "Proprietário atualizado com sucesso"
    });
    
  } catch (err) {
    res.status(500).json({ erro: "Erro ao atualizar proprietário" });
  }
});

// DELETE - Remover proprietário COM verificação de cliente
app.delete("/proprietarios/:id", async (req, res) => {
  try {
    const id = req.params.id;
    const { cliente_id } = req.query;
    
    if (!cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório na query" });
    }
    
    const resultado = await db.collection("proprietarios").deleteOne({ 
      _id: id,
      cliente_id: cliente_id // ✅ Só exclui se pertencer ao cliente
    });
    
    if (resultado.deletedCount === 0) {
      return res.status(404).json({ erro: "Proprietário não encontrado" });
    }
    
    res.json({ 
      sucesso: true, 
      mensagem: "Proprietário excluído com sucesso"
    });
    
  } catch (err) {
    res.status(500).json({ erro: "Erro ao remover proprietário" });
  }
});

//================= INSERIR COMPRADORES =============================
app.post("/compradores", async (req, res) => {

console.log("================================");
console.log("📥 BODY RECEBIDO /compradores");
console.log(req.body);
console.log("documento:", req.body.documento);
console.log("razao:", req.body.razao);
console.log("================================");

  try {

    const dados = req.body;

    if (!dados) {
      return res.status(400).json({
        sucesso: false,
        erro: "Dados não enviados"
      });
    }

    if (!dados.documento || !dados.razao) {
      return res.status(400).json({
        sucesso: false,
        erro: "Documento e Razão Social são obrigatórios"
      });
    }

    // =====================================================
    // 🔥 ID AUTOMÁTICO (CORREÇÃO CRÍTICA)
    // =====================================================

    const novoId =
    dados._id || gerarId();

    // =====================================================
    // 🔥 VERIFICA DUPLICIDADE
    // =====================================================

    const existente = await db.collection("compradores").findOne({
      _id: novoId
    });

    if (existente) {
      return res.status(409).json({
        sucesso: false,
        erro: "Comprador já existe com este ID"
      });
    }

    // =====================================================
    // 🔥 INSERT FINAL
    // =====================================================

    const novoComprador = {
      ...dados,
      _id: novoId,
      criadoEm: new Date(),
      atualizadoEm: new Date()
    };

    const resultado =
      await db.collection("compradores").insertOne(novoComprador);

    return res.status(201).json({
      sucesso: true,
      inserido: resultado.insertedId
    });

  } catch (error) {

    console.error("Erro ao inserir comprador:", error);

    return res.status(500).json({
      sucesso: false,
      erro: "Erro interno do servidor"
    });
  }
});

// GET - comprador local v2
app.get("/api-v2/compradores-local/:documento", async (req, res) => {

    try {

        const documento =
            req.params.documento.trim()
    		.replace(/[^a-zA-Z0-9]/g, "")
    		.toUpperCase();

        const { cliente_id } = req.query;

        const comprador =
            await db.collection("compradores").findOne({
                documento,
                cliente_id
            });

        if (!comprador) {
            return res.json({
                found: false
            });
        }

        return res.json({
            found: true,
            source: "comprador_local",
            data: comprador
        });

    } catch (err) {

        console.error(err);

        return res.status(500).json({
            found: false
        });
    }
});

// GET - comprador plataforma v2
app.get("/api-v2/compradores-plataforma/:documento", async (req, res) => {

    try {

        const documento =
            req.params.documento.trim()
    		.replace(/[^a-zA-Z0-9]/g, "")
    		.toUpperCase();

        const { cliente_id } = req.query;

        const comprador =
            await db.collection("compradores").findOne({
                documento,
                cliente_id: {
                    $ne: cliente_id
                }
            });

        if (!comprador) {

            return res.json({
                found: false
            });
        }

        return res.json({
            found: true,
            source: "comprador_plataforma",
            data: comprador
        });

    } catch (err) {

        console.error(err);

        return res.status(500).json({
            found: false
        });
    }
});



//GET - Buscar comprador por documento v2
app.get("/api-v2/compradores/:documento", async (req, res) => {

    try {

        const documento = req.params.documento.trim()
    	.replace(/[^a-zA-Z0-9]/g, "")
    	.toUpperCase();

        const doc = await db.collection("compradores").findOne({
            documento
        });

        if (!doc) {
            return res.json({
                found: false,
                source: "comprador_local",
                data: null
            });
        }

        return res.json({
            found: true,
            source: "comprador_local",
            data: doc
        });

    } catch (err) {
        console.error(err);

        return res.json({
            found: false,
            source: "comprador_local",
            data: null,
            error: true
        });
    }
});

// GET - Buscar comprador por documento
app.get("/compradores/por-documento/:documento", async (req, res) => {
  try {
    const { documento } = req.params;

    if (!documento) {
      return res.status(400).json({
        erro: "Documento é obrigatório"
      });
    }

    // Remove caracteres não numéricos (CPF/CNPJ)
    const documentoLimpo = documento.trim()
    	.replace(/[^a-zA-Z0-9]/g, "")
    	.toUpperCase();

    const comprador = await db.collection("compradores").findOne({
      documento: documentoLimpo
    });

    if (!comprador) {
      return res.status(200).json({
        encontrado: false,
        status: "nok"
      });
    }

    return res.status(200).json({
      encontrado: true,
      status: "ok",
      comprador
    });

  } catch (error) {
    console.error("Erro ao buscar comprador:", error);
    return res.status(500).json({
      erro: "Erro interno do servidor"
    });
  }
});

// PUT - Atualizar comprador por ID (string)
app.put("/compradores/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const { dados } = req.body;

    if (!id) {
      return res.status(400).json({
        erro: "ID é obrigatório"
      });
    }

    if (!dados || typeof dados !== "object") {
      return res.status(400).json({
        erro: "Objeto 'dados' é obrigatório para atualização"
      });
    }

    // Verifica se o comprador existe
    const compradorExistente = await db.collection("compradores").findOne({
      _id: id
    });

    if (!compradorExistente) {
      return res.status(404).json({
        encontrado: false,
        status: "nok",
        mensagem: "Comprador não encontrado"
      });
    }

    // Proteção contra alteração de campos sensíveis
    delete dados._id;

    const resultado = await db.collection("compradores").updateOne(
      { _id: id },
      { $set: dados }
    );

    return res.status(200).json({
      encontrado: true,
      status: "ok",
      modificados: resultado.modifiedCount
    });

  } catch (error) {
    console.error("Erro ao atualizar comprador:", error);
    return res.status(500).json({
      erro: "Erro interno do servidor"
    });
  }
});

// ======================= CLIENTES =======================

// GET clientes plataforma v2
app.get("/api-v2/clientes-plataforma/:documento", async (req, res) => {

    try {

        const documento =
            req.params.documento.trim()
    		.replace(/[^a-zA-Z0-9]/g, "")
    		.toUpperCase();

        const { cliente_id } = req.query;

        const cliente =
            await db.collection("clientes").findOne({
                documento,
                _id: { $ne: cliente_id }
            });

        if (!cliente) {

            return res.json({
                found: false
            });
        }

        return res.json({
            found: true,
            source: "cliente_plataforma",
            data: cliente
        });

    } catch (err) {

        console.error(err);

        res.status(500).json({
            found: false
        });
    }
});



// GET clientes-local v2
app.get("/api-v2/clientes-local/:documento", async (req, res) => {

    try {

        const documento =
            req.params.documento.trim()
    		.replace(/[^a-zA-Z0-9]/g, "")
    		.toUpperCase();

        const { cliente_id } = req.query;

        const cliente =
            await db.collection("clientes").findOne({
                documento,
                _id: cliente_id
            });

        if (!cliente) {
            return res.json({
                found: false
            });
        }

        return res.json({
            found: true,
            source: "cliente_local",
            data: cliente
        });

    } catch (err) {

        console.error(err);

        res.status(500).json({
            found: false
        });
    }
});

//GET clientes v2
app.get("/api-v2/clientes/:documento", async (req, res) => {

    try {

        const documento = req.params.documento.trim()
    		.replace(/[^a-zA-Z0-9]/g, "")
    		.toUpperCase();

        const cliente = await db.collection("clientes").findOne({
            documento
        });

        return res.json({
            found: !!cliente,
            source: "cliente_plataforma",
            data: cliente || null
        });

    } catch (err) {
        console.error(err);
        res.status(500).json({ found: false });
    }
});

//=========== GET - Buscar cliente por documento ===========
app.get("/clientes/por-documento/:doc", async (req, res) => {
  try {

    const db = req.app.locals.db;

    const doc = req.params.doc.trim()
    	.replace(/[^a-zA-Z0-9]/g, "")
    	.toUpperCase();

    const cliente = await db.collection("clientes").findOne(
      { documento: doc },
      { projection: { _id: 1 } }
    );

    return res.json({
      existe: !!cliente
    });

  } catch (err) {
    console.error(err);
    res.status(500).json({ existe: false });
  }
});

// GET - Listar todos os clientes
app.get("/clientes", async (req, res) => {
  try {
    const clientes = await db.collection("clientes").find().toArray();
    res.json(clientes);
  } catch (err) {
    console.error("Erro ao buscar clientes:", err);
    res.status(500).json({ erro: "Erro ao buscar clientes" });
  }
});

// GET - Buscar um cliente por ID
app.get("/clientes/:id", async (req, res) => {
  try {
    const id = req.params.id;
    //const cliente = await db.collection("clientes").findOne({ _id: new ObjectId(id) });
    const cliente = await db.collection("clientes").findOne({ _id: id });
    if (!cliente) return res.status(404).json({ erro: "Cliente não encontrado" });
    res.json(cliente);
  } catch (err) {
    res.status(500).json({ erro: "Erro ao buscar cliente" });
  }
});




 
// =====================================================
// POST - ADICIONAR NOVO CLIENTE
// =====================================================

app.post("/clientes", async (req, res) => {

    try {

        // =============================================
        // 1. AUTENTICAR BACKEND WIX
        // =============================================

        const secretRecebido = req.headers["x-clientes-secret"];
        const secretCorreto = process.env.CLIENTES_API_SECRET;

        if (!secretCorreto || secretRecebido !== secretCorreto) {
            return res.status(401).json({
                ok: false,
                erro: "Não autorizado."
            });
        }

        // =============================================
        // 2. VALIDAR DADOS OBRIGATÓRIOS
        // =============================================

        const dados = req.body;

        if (!dados || typeof dados !== "object") {
            return res.status(400).json({
                ok: false,
                erro: "Dados do cliente não informados."
            });
        }

        const documento = String(dados.documento || "")
            .replace(/[^a-zA-Z0-9]/g, "")
            .toUpperCase();

        if (!documento) {
            return res.status(400).json({
                ok: false,
                erro: "Documento do cliente é obrigatório."
            });
        }



	// =============================================
	// 3. RECEBER ID GERADO PELO BACKEND WIX
	// =============================================

	const clienteId = String(dados.cliente_id || "").trim();

	if (!clienteId) {
    	return res.status(400).json({
        ok: false,
        erro: "cliente_id não foi informado."
   	 });
	}


        // =============================================
        // 4. IDENTIFICAR AGENTE DE ORIGEM
        // =============================================

        let agenteId;
        let agenteWalletId;
        let agenteTipo;
        let agentePercentual;

        const origem = String(dados.agente_tipo || "").trim();

        if (origem === "parceiro") {

            agenteId = String(dados.agente_id || "").trim();

            if (!agenteId) {
                return res.status(400).json({
                    ok: false,
                    erro: "Identificação do parceiro não informada."
                });
            }

            const agente = await db.collection("agentes").findOne({
                _id: agenteId,
                tipo: "parceiro",
                status: "ativo"
            });

            if (!agente) {
                return res.status(400).json({
                    ok: false,
                    erro: "Parceiro não encontrado ou inativo."
                });
            }

            agenteWalletId = descriptografarAgente(
                agente.walletId
            );

            if (!agenteWalletId) {
                return res.status(400).json({
                    ok: false,
                    erro: "Wallet do parceiro não encontrada."
                });
            }

            agenteTipo = "parceiro";
            agentePercentual = 30;

        } else if (origem === "plataforma") {

            agenteId = String(dados.agente_id || "").trim();

            agenteWalletId = String(
                dados.agente_wallet_id || ""
            ).trim();

            if (!agenteId || !agenteWalletId) {
                return res.status(400).json({
                    ok: false,
                    erro: "Dados do agente plataforma incompletos."
                });
            }

            agenteTipo = "plataforma";
            agentePercentual = 80;

        } else {

            return res.status(400).json({
                ok: false,
                erro: "Origem do cadastro inválida."
            });

        }

        // =============================================
        // 5. VERIFICAR DOCUMENTO DUPLICADO
        // =============================================

        const existenteDocumento = await db.collection("clientes").findOne({
            documento
        });

        if (existenteDocumento) {
            return res.status(400).json({
                ok: false,
                codigo: "DOCUMENTO_DUPLICADO",
                campo: "documento",
                erro: "Cliente já cadastrado com este documento."
            });
        }

        // =============================================
        // 6. VERIFICAR E-MAIL DUPLICADO
        // =============================================

        const email = String(dados.email || "")
            .trim()
            .toLowerCase();

        if (email) {

            const emailRegex = new RegExp(
                "^" + email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$",
                "i"
            );

            const existenteEmail = await db.collection("clientes").findOne({
                email: emailRegex
            });

            if (existenteEmail) {
                return res.status(400).json({
                    ok: false,
                    codigo: "EMAIL_CLIENTE_DUPLICADO",
                    campo: "email",
                    erro: "Este e-mail já está cadastrado para outro cliente. Informe outro e-mail."
                });
            }
        }

        // =============================================
        // 7. MONTAR DOCUMENTO PERMITIDO
        // =============================================

        const novoCliente = {

            _id: clienteId,
            cliente_id: clienteId,

            situacao: String(dados.situacao || "").trim(),
            pagamento_dia: String(dados.pagamento_dia || "").trim(),
            pagamento_status: String(dados.pagamento_status || "").trim(),

            nivel: dados.nivel || 1,

            documento,

            razao: String(dados.razao || "").trim(),
            creci: String(dados.creci || "").trim(),
            tipocreci: dados.tipocreci || "",
            estadocreci: String(dados.estadocreci || "").trim(),
            tipo: String(dados.tipo || "").trim(),

            logradouro: String(dados.logradouro || "").trim(),
            numero: String(dados.numero || "").trim(),
            complemento: String(dados.complemento || "").trim(),
            bairro: String(dados.bairro || "").trim(),
            cep: String(dados.cep || "").trim(),
            municipio: String(dados.municipio || "").trim(),
            uf: String(dados.uf || "").trim(),

            fone1: String(dados.fone1 || "").trim(),
            fone2: String(dados.fone2 || "").trim(),

            email,

            responsavel: String(dados.responsavel || "").trim(),
            cpfresp: String(dados.cpfresp || "").replace(/\D/g, ""),
            emailresp: String(dados.emailresp || "").trim(),
            funcao: String(dados.funcao || "").trim(),

            fone1resp: String(dados.fone1resp || "").trim(),
            fone2resp: String(dados.fone2resp || "").trim(),

            obspj: String(dados.obsPJ || "").trim(),

            codigo: String(dados.codigo || "").trim(),
            natureza: String(dados.natureza || "").trim(),

            logo: dados.logo || {},

            // =========================================
            // ORIGEM DO CADASTRO
            // =========================================

            agente_id: agenteId,
            agente_wallet_id: criptografarAgente(
            agenteWalletId
            ),
            agente_tipo: agenteTipo,
            agente_percentual: agentePercentual,

            criadoEm: new Date(),
            atualizadoEm: new Date()
        };

        // =============================================
        // 8. GRAVAR NO MONGODB
        // =============================================

        const resultado = await db.collection("clientes").insertOne(
            novoCliente
        );

        return res.status(201).json({

            sucesso: true,
            ok: true,

            _id: resultado.insertedId.toString(),
            cliente_id: clienteId,

            agente_id: agenteId,
            agente_tipo: agenteTipo,
            agente_percentual: agentePercentual

        });

    } catch (err) {

        // =============================================
        // 9. TRATAR DUPLICIDADE
        // =============================================

        if (err.code === 11000) {

            const campo = Object.keys(err.keyValue || {})[0];

            return res.status(400).json({
                ok: false,
                erro: `Já existe um cliente com este ${campo || "identificador"}.`
            });
        }

        console.error("Erro ao criar cliente:", err);

        return res.status(500).json({
            ok: false,
            erro: "Erro ao criar cliente."
        });
    }

});





// PUT - Atualizar cliente
app.put("/clientes/:id", async (req, res) => {
  try {
    const id = req.params.id;
    const dados = req.body;
    dados.atualizadoEm = new Date();
    const resultado = await db.collection("clientes").updateOne(
      //{ _id: new ObjectId(id) },
      { _id: id },
      { $set: dados }
    );
    res.json({ sucesso: true, resultado });
  } catch (err) {
    res.status(500).json({ erro: "Erro ao atualizar cliente" });
  }
});

// DELETE - Remover cliente
app.delete("/clientes/:id", async (req, res) => {
  try {
    const id = req.params.id;
    //const resultado = await db.collection("clientes").deleteOne({ _id: new ObjectId(id) });
    const resultado = await db.collection("clientes").deleteOne({ _id: id });
    res.json({ sucesso: true, resultado });
  } catch (err) {
    res.status(500).json({ erro: "Erro ao remover cliente" });
  }
});


// ======================= USERS COM SEGURANÇA =======================

// GET - Buscar usuário por email e cliente_id
app.get("/users/email/:email", async (req, res) => {
    try {
        const email = String(req.params.email || "").trim().toLowerCase();
        const cliente_id = String(req.query.cliente_id || "").trim();

        if (!email || !cliente_id) {
            return res.status(400).json({
                sucesso: false,
                mensagem: "E-mail e cliente_id são obrigatórios."
            });
        }

        console.log("🔍 BUSCA PARA RECUPERAÇÃO:", {
            email,
            cliente_id
        });

        const user = await db.collection("users").findOne({
            email,
            cliente_id
        });

        if (!user) {
            return res.status(404).json({
                sucesso: false,
                mensagem: "Usuário não encontrado neste cliente."
            });
        }

        const { senha, ...userSemSenha } = user;

        console.log("✅ Usuário localizado:", {
            usuario_id: user._id,
            cliente_id: user.cliente_id
        });

        res.json({
            sucesso: true,
            usuario: userSemSenha,
            mensagem: "Usuário encontrado."
        });

    } catch (err) {
        console.error("❌ Erro ao buscar usuário por email:", err);

        res.status(500).json({
            sucesso: false,
            mensagem: "Erro ao buscar usuário."
        });
    }
});

// ===============================================
// PUT SYNC USERS V2
// ===============================================

app.put("/api-v2/users/sync", async (req, res) => {

    try {


        console.log("================================");
        console.log("🔵 USERS SYNC V2 INICIO");
        console.log("================================");


        console.log("📦 PAYLOAD RECEBIDO:");
        console.log(req.body);



        const {

            documento,
            cliente_id,

            nome,
            email,
            birthDate,

            funcao,

            cep,
            logradouro,
            numero,
            complemento,
            bairro,
            municipio,
            uf,

            fone1,
            fone2,

            walletId,
            accountId

        } = req.body;



        // ==========================================
        // VALIDAÇÃO
        // ==========================================

        if(!documento || !cliente_id){

            console.log("⛔ DADOS OBRIGATÓRIOS AUSENTES");


            return res.status(400).json({

                ok:false,

                error:"missing_data"

            });

        }



        // ==========================================
        // NORMALIZA DOCUMENTO
        // CPF / CNPJ NOVO ALFANUMÉRICO
        // ==========================================

        const doc = String(documento)
            .replace(/[^a-zA-Z0-9]/g,"")
            .toUpperCase();



        console.log("🔎 DOCUMENTO NORMALIZADO");

        console.log({

            recebido: documento,

            tratado: doc,

            cliente_id

        });



        // ==========================================
        // BUSCA USER LOCAL
        // ==========================================


        let user = await db.collection("users")
            .findOne({

                documento: doc,

                cliente_id

            });



        console.log(
            "🔎 RESULTADO BUSCA PRINCIPAL:",
            user
        );



        // ==========================================
        // FALLBACK
        // CASO DOCUMENTO ANTIGO TENHA FORMATAÇÃO
        // ==========================================


        if(!user){


            const docLimpo = String(documento)
                .trim()
    		.replace(/[^a-zA-Z0-9]/g, "")
    		.toUpperCase();



            if(docLimpo !== doc){


                user = await db.collection("users")
                    .findOne({

                        documento:docLimpo,

                        cliente_id

                    });



                console.log(
                    "🔎 RESULTADO FALLBACK:",
                    user
                );


            }

        }




        // ==========================================
        // EXISTE USER
        // SEMPRE UPDATE
        // ==========================================


        if(user){


            console.log(
                "🟢 USER EXISTENTE -> UPDATE",
                user._id
            );



            await db.collection("users")
            .updateOne(

                {
                    _id:user._id
                },


                {

                    $set:{


                        comprador:true,

                        atualizadoEm:new Date()

                    }

                }

            );



            return res.json({

                ok:true,

                action:"updated",

                id:user._id

            });


        }





        // ==========================================
        // SEGUNDA GARANTIA
        // ANTES DO INSERT
        // ==========================================


        const existeAntesInsert =
            await db.collection("users")
            .findOne({

                documento:doc,

                cliente_id

            });



        if(existeAntesInsert){


            console.log(
                "⚠️ USER ENCONTRADO NA SEGUNDA VERIFICAÇÃO"
            );



            await db.collection("users")
            .updateOne(

                {
                    _id:existeAntesInsert._id
                },


                {

                    $set:{
    			comprador:true,

    			nome:
        		nome ?? existeAntesInsert.nome,

    			email:
        		email ?? existeAntesInsert.email,

    			birthDate:
        		birthDate ?? existeAntesInsert.birthDate,

    			funcao:
        		funcao ?? existeAntesInsert.funcao,

    			walletId:
        		walletId ?? existeAntesInsert.walletId,

    			accountId:
        		accountId ?? existeAntesInsert.accountId,

    			atualizadoEm:new Date()
			}

                }

            );



            return res.json({

                ok:true,

                action:"updated_after_check",

                id:existeAntesInsert._id

            });


        }





        // ==========================================
        // INSERT NOVO USER
        // ==========================================


        const newUser = {


            _id: await gerarId(),


            documento:doc,


            cliente_id,



            nome,

            email,

	    senha: await bcrypt.hash("password", 10),

            birthDate,

            funcao,

            cep,

            logradouro,

            numero,

            complemento,

            bairro,

            municipio,

            uf,



            fone1,

            fone2,



            walletId,

            accountId,



            comprador:true,


            nivel:7,



            criadoEm:new Date(),

            atualizadoEm:new Date()


        };



        console.log(
    		"🆕 INSERT NOVO USER:",
    	{
        documento: newUser.documento,
        cliente_id: newUser.cliente_id,
        nome: newUser.nome,
        email: newUser.email,
        funcao: newUser.funcao,
        comprador: newUser.comprador
    	}
);



        await db.collection("users")
            .insertOne(newUser);



        console.log(
            "🟢 USER INSERIDO"
        );



        return res.json({

            ok:true,

            action:"inserted",

            id:newUser._id

        });



    }



    catch(err){


        console.error(
            "💥 USERS SYNC V2 ERRO:",
            err
        );



        return res.status(500)
        .json({

            ok:false,

            error:"internal_error",

            message:err.message,

            code:err.code || null,

            keyPattern:err.keyPattern || null,

            keyValue:err.keyValue || null

        });


    }


});


// GET - Users v2 (FINAL CORRIGIDO)
app.get("/api-v2/users/:documento", async (req, res) => {

    try {

        const documento =
            req.params.documento.replace(/\D/g, "");

        const { cliente_id } = req.query;

        if (!cliente_id) {
            return res.status(400).json({
                found: false,
                source: "missing_cliente_id"
            });
        }


        const user =
            await db.collection("users").findOne({
                documento,
                cliente_id
            });


        if (user) {

            return res.json({
                found: true,
                source: "user_local",
                data: user
            });

        }


        return res.status(404).json({
            found: false,
            source: "none"
        });


    } catch(err){

        console.error(err);

        return res.status(500).json({
            found:false,
            source:"error"
        });
    }
});

// GET - Listar usuários APENAS do cliente
app.get("/users", async (req, res) => {
  try {
    const { cliente_id, nivel_gt, nivel, limit = 1000, sort } = req.query;
    
    if (!cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório na query" });
    }
    
    // ✅ Filtro base por cliente
    let filter = { cliente_id: cliente_id };
    
    // ✅ Filtros adicionais
    if (nivel_gt) filter.nivel = { $gt: parseInt(nivel_gt) };
    if (nivel) filter.nivel = parseInt(nivel);
    
    const options = {
      limit: parseInt(limit)
    };
    
    // ✅ Ordenação
    if (sort) {
      const sortFields = sort.split(',').reduce((acc, field) => {
        const [fieldName, order] = field.split(':');
        acc[fieldName] = order === 'desc' ? -1 : 1;
        return acc;
      }, {});
      options.sort = sortFields;
    }
    
    const users = await db.collection("users")
      .find(filter, options)
      .toArray();
      
    res.json(users);
  } catch (err) {
    console.error("Erro ao buscar usuários:", err);
    res.status(500).json({ erro: "Erro ao buscar usuários" });
  }
});


//=============== BUSCA USERS GLOBAL ============
app.get("/api-v2/users-global/:documento", async (req, res) => {

    try {

        const documento =
            req.params.documento.replace(/\D/g, "");

        const { cliente_id } = req.query;

        if (!cliente_id) {
            return res.status(400).json({
                found: false,
                source: "missing_cliente_id"
            });
        }

        const user =
            await db.collection("users").findOne({
                documento,
                cliente_id: {
                    $ne: cliente_id
                }
            });

        if (!user) {

            return res.status(404).json({
                found: false,
                source: "none",
                data: null
            });
        }

        return res.json({

            found: true,

            source: "user_global",

            data: user
        });

    } catch (err) {

        console.error(
            "❌ Erro users-global:",
            err
        );

        return res.status(500).json({
            found: false,
            source: "error",
            data: null
        });
    }
});


// GET - Buscar um usuário por ID COM verificação de cliente
app.get("/users/:id", async (req, res) => {
  try {
    const id = req.params.id;
    const { cliente_id } = req.query;
    
    if (!cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório na query" });
    }
    
    const user = await db.collection("users").findOne({ 
      _id: id,
      cliente_id: cliente_id // ✅ Só retorna se pertencer ao cliente
    });
    
    if (!user) {
      return res.status(404).json({ erro: "Usuário não encontrado" });
    }
    
    res.json(user);
  } catch (err) {
    res.status(500).json({ erro: "Erro ao buscar usuário" });
  }
});

app.post("/recuperacao/redefinir-senha", async (req, res) => {
    try {
        const email = String(req.body.email || "")
            .trim()
            .toLowerCase();

        const cliente_id = String(req.body.cliente_id || "").trim();
        const novaSenha = String(req.body.novaSenha || "");
        const token = String(req.body.token || "").trim();

        if (!email || !cliente_id || !novaSenha || !token) {
            return res.status(400).json({
                sucesso: false,
                mensagem: "Dados obrigatórios não informados."
            });
        }

        if (!process.env.RECUPERACAO_SECRET) {
            throw new Error("RECUPERACAO_SECRET não configurada.");
        }

        // =========================================
        // 1. CALCULA O HASH DO TOKEN
        // =========================================

        const tokenHash = createHmac(
            "sha256",
            process.env.RECUPERACAO_SECRET
        )
        .update(token)
        .digest("hex");

        // =========================================
        // 2. CONFERE E CONSOME A AUTORIZAÇÃO
        // =========================================

        const agora = new Date();

        const autorizacao = await db
            .collection("recuperacao_senhas")
            .updateOne(
                {
                    email,
                    cliente_id,
                    tokenRedefinicaoHash: tokenHash,
                    tokenExpiracao: { $gt: agora },
                    utilizado: { $ne: true }
                },
                {
                    $set: {
                        utilizado: true,
                        utilizadoEm: agora
                    }
                }
            );

        if (autorizacao.modifiedCount !== 1) {
            return res.status(403).json({
                sucesso: false,
                mensagem: "Autorização inválida ou expirada. Solicite um novo código."
            });
        }

        // =========================================
        // 3. ATUALIZA SOMENTE O USUÁRIO DO CLIENTE
        // =========================================

        const resultado = await db.collection("users").updateOne(
            {
                email,
                cliente_id
            },
            {
                $set: {
                    senha: novaSenha,
                    atualizadoEm: agora.toISOString()
                }
            }
        );

        if (resultado.matchedCount !== 1) {
            return res.status(404).json({
                sucesso: false,
                mensagem: "Usuário não encontrado neste cliente."
            });
        }

        console.log("✅ SENHA ATUALIZADA:", {
            cliente_id
        });

        return res.json({
            sucesso: true,
            mensagem: "Senha redefinida com sucesso!"
        });

    } catch (err) {
        console.error("❌ ERRO AO REDEFINIR SENHA:", err);

        return res.status(500).json({
            sucesso: false,
            mensagem: "Erro interno ao redefinir senha."
        });
    }
});

// POST - Criar novo usuário COM validação
app.post("/users", async (req, res) => {
  try {
    const dados = req.body;
    
    // ✅ Validação obrigatória
    if (!dados.cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório no body" });
    }
    
    // ✅ Verifica se email já existe no MESMO cliente
    if (dados.email) {
      const existente = await db.collection("users").findOne({
        email: dados.email,
        cliente_id: dados.cliente_id
      });
      
      if (existente) {
        return res.status(400).json({ 
          erro: "Email já cadastrado para este cliente" 
        });
      }
    }
    
    // ✅ Verifica se documento já existe no MESMO cliente
    if (dados.documento) {
      const existente = await db.collection("users").findOne({
        documento: dados.documento,
        cliente_id: dados.cliente_id
      });
      
      if (existente) {
        return res.status(400).json({ 
          erro: "Documento já cadastrado para este cliente" 
        });
      }
    }
    
    	dados.criadoEm = new Date();
	dados.atualizadoEm = new Date();
	dados._id = await gerarId();

	const resultado =     await db.collection("users").insertOne(dados);
    
    res.json({ 
      sucesso: true, 
      _id: resultado.insertedId.toString(),
      mensagem: "Usuário criado com sucesso"
    });
    
  
} catch (err) {

    console.error("====================================");
    console.error("❌ ERRO AO CRIAR USUÁRIO");
    console.error("Mensagem:", err.message);
    console.error("Código:", err.code);
    console.error("Nome:", err.name);
    console.error("Campo duplicado:", err.keyValue || null);
    console.error("====================================");

    if (err.code === 11000) {

        const campo = Object.keys(err.keyValue || {})[0];

        return res.status(400).json({
            ok: false,
            codigo: "USUARIO_DUPLICADO",
            campo: campo || "desconhecido",
            erro: `Já existe um usuário com este ${campo || "identificador"}.`
        });
    }

    return res.status(500).json({
        ok: false,
        erro: "Erro ao criar usuário",
        detalhe: err.message
    });
}
});


// =========================================================
// PATCH - Atualizar usuário comprador que estava no nível 7
// =========================================================

app.patch("/users/:id/nivel", async (req, res) => {

  try {

    const id = req.params.id;
    const { cliente_id } = req.query;

    const {
      nivel,
      email,
      fone1,
      fone2,
      obs,
      cep,
      logradouro,
      numero,
      complemento,
      bairro,
      municipio,
      uf,
      comissao
    } = req.body;


    // =====================================================
    // VALIDAÇÃO CLIENTE
    // =====================================================

    if (!cliente_id) {

      return res.status(400).json({
        erro: "cliente_id é obrigatório na query"
      });

    }


    // =====================================================
    // VALIDAÇÃO NIVEL
    // =====================================================

    if (
      nivel === undefined ||
      nivel === null ||
      nivel === ""
    ) {

      return res.status(400).json({
        erro: "nivel é obrigatório"
      });

    }

    const nivelNumerico = Number(nivel);

    if (!Number.isInteger(nivelNumerico)) {

      return res.status(400).json({
        erro: "nivel inválido"
      });

    }


    // =====================================================
    // VALIDAÇÃO COMISSÃO
    // =====================================================

    const comissaoNumerica =
      typeof comissao === "number"
        ? comissao
        : 0;

    if (!Number.isFinite(comissaoNumerica)) {

      return res.status(400).json({
        erro: "comissao inválida"
      });

    }


    // =====================================================
    // BUSCAR USUÁRIO
    // =====================================================

    const usuario =
      await db.collection("users").findOne({
        _id: id,
        cliente_id
      });

    console.log(
      "👤 USUÁRIO ENCONTRADO:",
      usuario
        ? JSON.stringify(usuario, null, 2)
        : null
    );


    if (!usuario) {

      return res.status(404).json({
        erro: "Usuário não encontrado"
      });

    }


    // =====================================================
    // GARANTIA: PRECISA SER COMPRADOR
    // =====================================================

    if (usuario.comprador !== true) {

      console.log(
        "❌ Usuário não está marcado como comprador"
      );

      return res.status(400).json({
        erro:
          "O usuário não está cadastrado como comprador"
      });

    }


    // =====================================================
    // GARANTIA: O USUÁRIO PRECISA ESTAR NO NÍVEL 7
    // ANTES DA ALTERAÇÃO
    // =====================================================

    if (Number(usuario.nivel) !== 7) {

      console.log(
        "❌ Usuário não está mais no nível 7"
      );

      return res.status(400).json({
        erro:
          "Este usuário não está mais no nível 7 e não pode utilizar esta operação"
      });

    }


    // =====================================================
    // CAMPOS PERMITIDOS PARA ATUALIZAÇÃO
    // =====================================================

    const camposParaAtualizar = {

      nivel: nivelNumerico,

      email:
        typeof email === "string"
          ? email.trim()
          : "",

      fone1:
        typeof fone1 === "string"
          ? fone1.trim()
          : "",

      fone2:
        typeof fone2 === "string"
          ? fone2.trim()
          : "",

      obs:
        typeof obs === "string"
          ? obs.trim()
          : "",

      // COMISSÃO É NUMBER
      comissao: comissaoNumerica,

      cep:
        typeof cep === "string"
          ? cep.trim()
          : "",

      logradouro:
        typeof logradouro === "string"
          ? logradouro.trim()
          : "",

      numero:
        typeof numero === "string"
          ? numero.trim()
          : "",

      complemento:
        typeof complemento === "string"
          ? complemento.trim()
          : "",

      bairro:
        typeof bairro === "string"
          ? bairro.trim()
          : "",

      municipio:
        typeof municipio === "string"
          ? municipio.trim()
          : "",

      uf:
        typeof uf === "string"
          ? uf.trim()
          : "",

      atualizadoEm: new Date()

    };


    // =====================================================
    // IMPORTANTE:
    //
    // NÃO estamos recebendo nem atualizando:
    //
    // _id
    // cliente_id
    // nome
    // documento
    // comprador
    // walletId
    // accountId
    // senha
    // criadoEm
    // proprietario
    // responsavel
    // responsavel_id
    //
    // Portanto esses campos permanecem intactos.
    // =====================================================


    console.log(
      "📝 CAMPOS QUE SERÃO ATUALIZADOS:",
      JSON.stringify(
        camposParaAtualizar,
        null,
        2
      )
    );


    console.log(
      "💰 COMISSÃO RECEBIDA:",
      comissao,
      "| tipo:",
      typeof comissao
    );

    console.log(
      "💰 COMISSÃO QUE SERÁ SALVA:",
      comissaoNumerica,
      "| tipo:",
      typeof comissaoNumerica
    );


    // =====================================================
    // ATUALIZAR USUÁRIO
    // =====================================================

    const resultado =
      await db.collection("users").updateOne(

        {
          _id: id,
          cliente_id,
          comprador: true,
          nivel: usuario.nivel
        },

        {
          $set: camposParaAtualizar
        }

      );


    console.log(
      "📊 matchedCount:",
      resultado.matchedCount
    );

    console.log(
      "📊 modifiedCount:",
      resultado.modifiedCount
    );


    if (resultado.matchedCount === 0) {

      return res.status(404).json({
        erro:
          "Usuário não encontrado ou deixou de atender às condições de atualização"
      });

    }


    // =====================================================
    // BUSCAR USUÁRIO ATUALIZADO
    // =====================================================

    const usuarioAtualizado =
      await db.collection("users").findOne({
        _id: id,
        cliente_id
      });


    // =====================================================
    // SUCESSO
    // =====================================================

    console.log("======================================");
    console.log("✅ USUÁRIO ATUALIZADO COM SUCESSO");
    console.log("🆔 _id:", id);
    console.log(
      "📊 nível:",
      usuario.nivel,
      "→",
      nivelNumerico
    );
    console.log(
      "💰 comissão:",
      usuario.comissao,
      "→",
      usuarioAtualizado.comissao
    );
    console.log("======================================");


    return res.json({

      sucesso: true,

      mensagem:
        "Usuário comprador atualizado com sucesso",

      data: {

        _id:
          usuarioAtualizado._id,

        cliente_id:
          usuarioAtualizado.cliente_id,

        nome:
          usuarioAtualizado.nome,

        documento:
          usuarioAtualizado.documento,

        nivel:
          usuarioAtualizado.nivel,

        comprador:
          usuarioAtualizado.comprador,

        email:
          usuarioAtualizado.email,

        fone1:
          usuarioAtualizado.fone1,

        fone2:
          usuarioAtualizado.fone2,

        cep:
          usuarioAtualizado.cep,

        logradouro:
          usuarioAtualizado.logradouro,

        numero:
          usuarioAtualizado.numero,

        complemento:
          usuarioAtualizado.complemento,

        bairro:
          usuarioAtualizado.bairro,

        municipio:
          usuarioAtualizado.municipio,

        uf:
          usuarioAtualizado.uf,

        obs:
          usuarioAtualizado.obs,

        comissao:
          usuarioAtualizado.comissao,

        walletId:
          usuarioAtualizado.walletId,

        accountId:
          usuarioAtualizado.accountId

      }

    });


  } catch (err) {

    console.error(
      "💥 ERRO PATCH /users/:id/nivel:",
      err
    );

    return res.status(500).json({
      erro:
        "Erro ao atualizar usuário comprador"
    });

  }

});


// PUT - Atualizar usuário COM verificação de cliente
app.put("/users/:id", async (req, res) => {
  try {

    const id = req.params.id;
    const dados = req.body;
    const { cliente_id } = req.query;

    console.log("======================================");
    console.log("🚀 PUT /users/:id");
    console.log("🆔 id:", id);
    console.log("🏢 cliente_id:", cliente_id);
    console.log("📦 body recebido:", JSON.stringify(dados, null, 2));
    console.log("======================================");

    if (!cliente_id) {
      return res.status(400).json({
        erro: "cliente_id é obrigatório na query"
      });
    }

    // ✅ Remove campos protegidos
    const {
      _id,
      cliente_id: bodyClienteId,
      criadoEm,
      ...camposParaAtualizar
    } = dados;

    camposParaAtualizar.atualizadoEm = new Date();

    console.log("📦 camposParaAtualizar:");
    console.log(JSON.stringify(camposParaAtualizar, null, 2));

    // =====================================================
    // EMAIL
    // =====================================================

    if (camposParaAtualizar.email) {

      const emailExistente =
        await db.collection("users").findOne({
          email: camposParaAtualizar.email,
          cliente_id,
          _id: { $ne: id }
        });

      console.log(
        "📧 emailExistente:",
        emailExistente?._id || null
      );

      if (emailExistente) {
        return res.status(400).json({
          erro: "Email já existe neste cliente"
        });
      }
    }

    // =====================================================
    // DOCUMENTO
    // =====================================================

    if (camposParaAtualizar.documento) {

      const docExistente =
        await db.collection("users").findOne({
          documento: camposParaAtualizar.documento,
          cliente_id,
          _id: { $ne: id }
        });

      console.log(
        "📄 docExistente:",
        docExistente?._id || null
      );

      if (docExistente) {
        return res.status(400).json({
          erro: "Documento já existe neste cliente"
        });
      }
    }

    // =====================================================
    // USUÁRIO ANTES
    // =====================================================

    const usuarioAntes =
      await db.collection("users").findOne({
        _id: id,
        cliente_id
      });

    console.log(
      "👤 usuarioAntes:",
      usuarioAntes
        ? JSON.stringify(usuarioAntes, null, 2)
        : null
    );

    // =====================================================
    // UPDATE
    // =====================================================

    const resultado =
      await db.collection("users").updateOne(
        {
          _id: id,
          cliente_id
        },
        {
          $set: camposParaAtualizar
        }
      );

    console.log("📊 matchedCount:", resultado.matchedCount);
    console.log("📊 modifiedCount:", resultado.modifiedCount);

    if (resultado.matchedCount === 0) {

      console.log(
        "❌ Usuário não encontrado para atualização"
      );

      return res.status(404).json({
        erro: "Usuário não encontrado"
      });
    }

    // =====================================================
    // USUÁRIO DEPOIS
    // =====================================================

    const usuarioDepois =
      await db.collection("users").findOne({
        _id: id,
        cliente_id
      });

    console.log(
      "👤 usuarioDepois:",
      usuarioDepois
        ? JSON.stringify(usuarioDepois, null, 2)
        : null
    );

    res.json({
      sucesso: true,
      mensagem: "Usuário atualizado com sucesso"
    });

  } catch (err) {

    console.error("💥 ERRO PUT USER:", err);

    res.status(500).json({
      erro: "Erro ao atualizar usuário"
    });
  }
});

// DELETE - Remover usuário COM verificação de cliente
app.delete("/users/:id", async (req, res) => {
  try {
    const id = req.params.id;
    const { cliente_id } = req.query;
    
    if (!cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório na query" });
    }
    
    const resultado = await db.collection("users").deleteOne({ 
      _id: id,
      cliente_id: cliente_id // ✅ Só exclui se pertencer ao cliente
    });
    
    if (resultado.deletedCount === 0) {
      return res.status(404).json({ erro: "Usuário não encontrado" });
    }
    
    res.json({ 
      sucesso: true, 
      mensagem: "Usuário excluído com sucesso"
    });
    
  } catch (err) {
    res.status(500).json({ erro: "Erro ao remover usuário" });
  }
});

// ============================ ROUTE UPDATE ORIGEM ============================

app.put("/origem/:collection/:id", async (req, res) => {

  try {

    const { collection, id } = req.params;
    const { dados } = req.body;

    // =====================================================
    // 🔥 COLLECTIONS PERMITIDAS
    // =====================================================

    const permitidas = [
      "users",
      "clientes",
      "proprietarios"
    ];

    if (!permitidas.includes(collection)) {
      return res.status(400).json({
        ok: false,
        erro: "Collection inválida"
      });
    }

    if (!id) {
      return res.status(400).json({
        ok: false,
        erro: "ID obrigatório"
      });
    }

    if (!dados || typeof dados !== "object") {
      return res.status(400).json({
        ok: false,
        erro: "Dados inválidos"
      });
    }

    // =====================================================
    // 🔥 PROTEÇÃO
    // =====================================================

    delete dados._id;

    // =====================================================
    // 🔥 GARANTE BUYER
    // =====================================================

    dados.buyer = true;
    dados.atualizadoEm = new Date();

    // =====================================================
    // 🔥 UPDATE
    // =====================================================

    const resultado = await db
      .collection(collection)
      .updateOne(
        { _id: id },
        { $set: dados }
      );

    return res.status(200).json({
      ok: true,
      modificados: resultado.modifiedCount
    });

  } catch (err) {

    console.error(err);

    return res.status(500).json({
      ok: false,
      erro: "Erro interno"
    });
  }
});

// ===============================
// PROPRIETÁRIO PLATAFORMA (SEM CLIENTE)
// ===============================
app.get("/proprietarios/plataforma/:documento", async (req, res) => {

  try {

    const documento = req.params.documento.trim()
    .replace(/[^a-zA-Z0-9]/g, "")
    .toUpperCase();

    if (!documento) {
      return res.status(400).json({ erro: "documento inválido" });
    }

    const prop = await db.collection("proprietarios").findOne({
      documento
    });

    if (!prop) {
      return res.status(404).json({ erro: "não encontrado" });
    }

    return res.json(prop);

  } catch (err) {

    console.error("proprietarios/plataforma erro:", err);

    return res.status(500).json({ erro: "erro interno" });
  }
});


//=========================== DOCUMENTO FINAL (BUYERS FIRST) ===========================
app.get("/resolver-documento-buyers-first/:documento", async (req, res) => {
  try {

    const documento = req.params.documento.trim()
    .replace(/[^a-zA-Z0-9]/g, "")
    .toUpperCase();
    const cliente_id = req.query.cliente_id;

    if (!cliente_id) {
      return res.status(400).json({ erro: "cliente_id obrigatório" });
    }

    if (!documento) {
      return res.status(400).json({ erro: "documento inválido" });
    }

    const isCPF = documento.length === 11;
    const isCNPJ = documento.length === 14;

    const buildResponse = (
      origem,
      data,
      cliente_id_registro,
      walletId,
      accountId
    ) => {

      const safeData = data ? structuredClone(data) : {};

      return {
        origem,
        data: safeData,
        walletId: walletId || null,
        accountId: accountId || null,
        criarNovo: false,
        cliente_id: cliente_id_registro || null,
        mesmoCliente: cliente_id_registro
          ? String(cliente_id_registro) === String(cliente_id)
          : false
      };
    };

    // =====================================================================
    // CPF (CORRIGIDO)
    // =====================================================================
    if (isCPF) {

      // 1) COMPRADORES DO CLIENTE (POR documento)
      const compradorLocal = await db.collection("compradores").findOne({
        documento,
        cliente_id
      });

      if (compradorLocal) {
        return res.json(
          buildResponse(
            "cpf_buyers",
            compradorLocal,
            compradorLocal.cliente_id,
            compradorLocal.walletId,
            compradorLocal.accountId
          )
        );
      }

      // 2) USERS DO CLIENTE (POR documento)
      const userLocal = await db.collection("users").findOne({
        documento,
        cliente_id
      });

      if (userLocal) {
        return res.json(
          buildResponse(
            "cpf_cli",
            userLocal,
            userLocal.cliente_id,
            userLocal.walletId,
            userLocal.accountId
          )
        );
      }

      // 3) USERS DA PLATAFORMA (QUALQUER CLIENTE)
      const userGlobal = await db.collection("users").findOne({
        documento
      });

      if (userGlobal) {
        return res.json(
          buildResponse(
            "cpf_global",
            userGlobal,
            userGlobal.cliente_id,
            userGlobal.walletId,
            userGlobal.accountId
          )
        );
      }

      // 4) NOVO (BIGCPF)
      return res.json({
        origem: "novo",
        data: {},
        walletId: null,
        accountId: null,
        criarNovo: true,
        cliente_id: null,
        mesmoCliente: false
      });
    }

    // =====================================================================
    // CNPJ (SEM ALTERAÇÃO)
    // =====================================================================
    if (isCNPJ) {

      const compradorLocal = await db.collection("compradores").findOne({
        documento,
        cliente_id
      });

      if (compradorLocal) {
        return res.json(
          buildResponse(
            "cnpj_buyers",
            compradorLocal,
            compradorLocal.cliente_id,
            compradorLocal.walletId,
            compradorLocal.accountId
          )
        );
      }

      const propLocal = await db.collection("proprietarios").findOne({
        documento,
        cliente_id
      });

      if (propLocal) {
        return res.json(
          buildResponse(
            "cnpj_prop",
            propLocal,
            propLocal.cliente_id,
            propLocal.walletId,
            propLocal.accountId
          )
        );
      }

      const cliente = await db.collection("clientes").findOne({ documento });

      if (cliente) {

        const novoComprador = {
          _id: gerarId(),
          cliente_id,
          documento,

          razao: cliente.razao || "",
          email: cliente.email || "",
          fone1: cliente.fone1 || "",
          fone2: cliente.fone2 || "",

          cep: cliente.cep || "",
          logradouro: cliente.logradouro || "",
          numero: cliente.numero || "",
          complemento: cliente.complemento || "",
          bairro: cliente.bairro || "",
          municipio: cliente.municipio || "",
          uf: cliente.uf || "",

          responsavel: cliente.responsavel || "",
          cpfresp: cliente.cpfresp || "",
          emailresp: cliente.emailresp || "",
          funcao: cliente.funcao || "",

          walletId: cliente.walletId || null,
          accountId: cliente.accountId || null,

          tipo: "auto_from_cliente"
        };

        await db.collection("compradores").insertOne(novoComprador);

        return res.json(
          buildResponse(
            "cnpj_cli",
            novoComprador,
            cliente.cliente_id,
            cliente.walletId,
            cliente.accountId
          )
        );
      }

      const compradorGlobal = await db.collection("compradores").findOne({ documento });

      if (compradorGlobal) {

        const origem =
          compradorGlobal.cliente_id === cliente_id
            ? "cnpj_buyers"
            : "cnpj_other_client";

        return res.json(
          buildResponse(
            origem,
            compradorGlobal,
            compradorGlobal.cliente_id,
            compradorGlobal.walletId,
            compradorGlobal.accountId
          )
        );
      }

      const propGlobal = await db.collection("proprietarios").findOne({ documento });

      if (propGlobal) {

        const origem =
          propGlobal.cliente_id === cliente_id
            ? "cnpj_prop"
            : "cnpj_prop_other_client";

        return res.json(
          buildResponse(
            origem,
            propGlobal,
            propGlobal.cliente_id,
            propGlobal.walletId,
            propGlobal.accountId
          )
        );
      }

      const externo = await buscarCnpj(documento);

      return res.json({
        origem: "buscarCnpj",
        data: externo,
        walletId: null,
        accountId: null,
        criarNovo: true,
        cliente_id: null,
        mesmoCliente: false
      });
    }

    return res.status(400).json({
      erro: "Documento deve ser CPF ou CNPJ válido"
    });

  } catch (err) {

    console.error("resolver-documento-buyers-first erro:", err);

    return res.status(500).json({
      erro: "erro interno"
    });
  }
});

// ======================= PLAYERS COM SEGURANÇA =======================

// GET - Listar players APENAS do cliente
app.get("/players", async (req, res) => {
  try {
    const { cliente_id, limit = 1000, sort } = req.query;
    
    if (!cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório na query" });
    }
    
    // ✅ Filtro base por cliente
    let filter = { cliente_id: cliente_id };
    
    const options = {
      limit: parseInt(limit)
    };
    
    // ✅ Ordenação
    if (sort) {
      const sortFields = sort.split(',').reduce((acc, field) => {
        const [fieldName, order] = field.split(':');
        acc[fieldName] = order === 'desc' ? -1 : 1;
        return acc;
      }, {});
      options.sort = sortFields;
    }
    
    const players = await db.collection("players")
      .find(filter, options)
      .toArray();
      
    res.json(players);
  } catch (err) {
    console.error("Erro ao buscar players:", err);
    res.status(500).json({ erro: "Erro ao buscar players" });
  }
});

// GET - Buscar um player por ID COM verificação de cliente
app.get("/players/:id", async (req, res) => {
  try {
    const id = req.params.id;
    const { cliente_id } = req.query;
    
    if (!cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório na query" });
    }
    
    const player = await db.collection("players").findOne({ 
      _id: id,
      cliente_id: cliente_id // ✅ Só retorna se pertencer ao cliente
    });
    
    if (!player) {
      return res.status(404).json({ erro: "Player não encontrado" });
    }
    
    res.json(player);
  } catch (err) {
    res.status(500).json({ erro: "Erro ao buscar player" });
  }
});

// POST - Criar novo player COM validação
app.post("/players", async (req, res) => {
  try {
    const dados = req.body;
    
    // ✅ Validação obrigatória
    if (!dados.cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório no body" });
    }
    
    // ✅ Verifica se email já existe no MESMO cliente
    if (dados.email) {
      const existente = await db.collection("players").findOne({
        email: dados.email,
        cliente_id: dados.cliente_id
      });
      
      if (existente) {
        return res.status(400).json({ 
          erro: "Email já cadastrado para este cliente" 
        });
      }
    }
    
    // ✅ Verifica se documento já existe no MESMO cliente
    if (dados.documento) {
      const existente = await db.collection("players").findOne({
        documento: dados.documento,
        cliente_id: dados.cliente_id
      });
      
      if (existente) {
        return res.status(400).json({ 
          erro: "Documento já cadastrado para este cliente" 
        });
      }
    }
    
    dados.criadoEm = new Date();
    dados.atualizadoEm = new Date();
    
    const resultado = await db.collection("players").insertOne(dados);
    
    res.json({ 
      sucesso: true, 
      _id: resultado.insertedId,
      mensagem: "Player criado com sucesso"
    });
    
  } catch (err) {
    res.status(500).json({ erro: "Erro ao criar player" });
  }
});

// PUT - Atualizar player COM verificação de cliente
app.put("/players/:id", async (req, res) => {
  try {
    const id = req.params.id;
    const dados = req.body;
    const { cliente_id } = req.query;
    
    if (!cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório na query" });
    }
    
    // ✅ Remove campos protegidos
    const { _id, cliente_id: bodyClienteId, criadoEm, ...camposParaAtualizar } = dados;
    
    camposParaAtualizar.atualizadoEm = new Date();
    
    // ✅ Verifica duplicidade de email (se for atualizar)
    if (camposParaAtualizar.email) {
      const emailExistente = await db.collection("players").findOne({
        email: camposParaAtualizar.email,
        cliente_id: cliente_id,
        _id: { $ne: id } // Exclui o próprio player
      });
      
      if (emailExistente) {
        return res.status(400).json({ erro: "Email já existe neste cliente" });
      }
    }
    
    // ✅ Verifica duplicidade de documento (se for atualizar)
    if (camposParaAtualizar.documento) {
      const docExistente = await db.collection("players").findOne({
        documento: camposParaAtualizar.documento,
        cliente_id: cliente_id,
        _id: { $ne: id }
      });
      
      if (docExistente) {
        return res.status(400).json({ erro: "Documento já existe neste cliente" });
      }
    }
    
    const resultado = await db.collection("players").updateOne(
      { 
        _id: id,
        cliente_id: cliente_id // ✅ Só atualiza se pertencer ao cliente
      },
      { $set: camposParaAtualizar }
    );
    
    if (resultado.matchedCount === 0) {
      return res.status(404).json({ erro: "Player não encontrado" });
    }
    
    res.json({ 
      sucesso: true, 
      mensagem: "Player atualizado com sucesso"
    });
    
  } catch (err) {
    res.status(500).json({ erro: "Erro ao atualizar player" });
  }
});

// DELETE - Remover player COM verificação de cliente
app.delete("/players/:id", async (req, res) => {
  try {
    const id = req.params.id;
    const { cliente_id } = req.query;
    
    if (!cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório na query" });
    }
    
    const resultado = await db.collection("players").deleteOne({ 
      _id: id,
      cliente_id: cliente_id // ✅ Só exclui se pertencer ao cliente
    });
    
    if (resultado.deletedCount === 0) {
      return res.status(404).json({ erro: "Player não encontrado" });
    }
    
    res.json({ 
      sucesso: true, 
      mensagem: "Player excluído com sucesso"
    });
    
  } catch (err) {
    res.status(500).json({ erro: "Erro ao remover player" });
  }
});

// ======================= TKS COM SEGURANÇA =======================

// GET - Listar tks APENAS do cliente
app.get("/tks", async (req, res) => {
  try {
    const { cliente_id, limit = 1000, sort } = req.query;
    
    if (!cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório na query" });
    }
    
    // ✅ Filtro base por cliente
    let filter = { cliente_id: cliente_id };
    
    const options = {
      limit: parseInt(limit)
    };
    
    // ✅ Ordenação
    if (sort) {
      const sortFields = sort.split(',').reduce((acc, field) => {
        const [fieldName, order] = field.split(':');
        acc[fieldName] = order === 'desc' ? -1 : 1;
        return acc;
      }, {});
      options.sort = sortFields;
    }
    
    const tks = await db.collection("tks")
      .find(filter, options)
      .toArray();
      
    res.json(tks);
  } catch (err) {
    console.error("Erro ao buscar tks:", err);
    res.status(500).json({ erro: "Erro ao buscar tks" });
  }
});

// GET - Buscar um tk por ID COM verificação de cliente
app.get("/tks/:id", async (req, res) => {
  try {
    const id = req.params.id;
    const { cliente_id } = req.query;
    
    if (!cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório na query" });
    }
    
    const tk = await db.collection("tks").findOne({ 
      _id: id,
      cliente_id: cliente_id // ✅ Só retorna se pertencer ao cliente
    });
    
    if (!tk) {
      return res.status(404).json({ erro: "Tk não encontrado" });
    }
    
    res.json(tk);
  } catch (err) {
    res.status(500).json({ erro: "Erro ao buscar tk" });
  }
});

// POST - Criar novo tk COM validação
app.post("/tks", async (req, res) => {
  try {
    const dados = req.body;
    
    // ✅ Validação obrigatória
    if (!dados.cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório no body" });
    }
    
    // ✅ Verifica se token já existe no MESMO cliente
    if (dados.token) {
      const existente = await db.collection("tks").findOne({
        token: dados.token,
        cliente_id: dados.cliente_id
      });
      
      if (existente) {
        return res.status(400).json({ 
          erro: "Token já cadastrado para este cliente" 
        });
      }
    }
    
    // ✅ Verifica se código já existe no MESMO cliente
    if (dados.codigo) {
      const existente = await db.collection("tks").findOne({
        codigo: dados.codigo,
        cliente_id: dados.cliente_id
      });
      
      if (existente) {
        return res.status(400).json({ 
          erro: "Código já cadastrado para este cliente" 
        });
      }
    }
    
    dados.criadoEm = new Date();
    dados.atualizadoEm = new Date();
    
    const resultado = await db.collection("tks").insertOne(dados);
    
    res.json({ 
      sucesso: true, 
      _id: resultado.insertedId,
      mensagem: "Tk criado com sucesso"
    });
    
  } catch (err) {
    res.status(500).json({ erro: "Erro ao criar tk" });
  }
});

// PUT - Atualizar tk COM verificação de cliente
app.put("/tks/:id", async (req, res) => {
  try {
    const id = req.params.id;
    const dados = req.body;
    const { cliente_id } = req.query;
    
    if (!cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório na query" });
    }
    
    // ✅ Remove campos protegidos
    const { _id, cliente_id: bodyClienteId, criadoEm, ...camposParaAtualizar } = dados;
    
    camposParaAtualizar.atualizadoEm = new Date();
    
    // ✅ Verifica duplicidade de token (se for atualizar)
    if (camposParaAtualizar.token) {
      const tokenExistente = await db.collection("tks").findOne({
        token: camposParaAtualizar.token,
        cliente_id: cliente_id,
        _id: { $ne: id } // Exclui o próprio tk
      });
      
      if (tokenExistente) {
        return res.status(400).json({ erro: "Token já existe neste cliente" });
      }
    }
    
    // ✅ Verifica duplicidade de código (se for atualizar)
    if (camposParaAtualizar.codigo) {
      const codigoExistente = await db.collection("tks").findOne({
        codigo: camposParaAtualizar.codigo,
        cliente_id: cliente_id,
        _id: { $ne: id }
      });
      
      if (codigoExistente) {
        return res.status(400).json({ erro: "Código já existe neste cliente" });
      }
    }
    
    const resultado = await db.collection("tks").updateOne(
      { 
        _id: id,
        cliente_id: cliente_id // ✅ Só atualiza se pertencer ao cliente
      },
      { $set: camposParaAtualizar }
    );
    
    if (resultado.matchedCount === 0) {
      return res.status(404).json({ erro: "Tk não encontrado" });
    }
    
    res.json({ 
      sucesso: true, 
      mensagem: "Tk atualizado com sucesso"
    });
    
  } catch (err) {
    res.status(500).json({ erro: "Erro ao atualizar tk" });
  }
});

// DELETE - Remover tk COM verificação de cliente
app.delete("/tks/:id", async (req, res) => {
  try {
    const id = req.params.id;
    const { cliente_id } = req.query;
    
    if (!cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório na query" });
    }
    
    const resultado = await db.collection("tks").deleteOne({ 
      _id: id,
      cliente_id: cliente_id // ✅ Só exclui se pertencer ao cliente
    });
    
    if (resultado.deletedCount === 0) {
      return res.status(404).json({ erro: "Tk não encontrado" });
    }
    
    res.json({ 
      sucesso: true, 
      mensagem: "Tk excluído com sucesso"
    });
    
  } catch (err) {
    res.status(500).json({ erro: "Erro ao remover tk" });
  }
});

// ======================= PROPRIEDADES COM SEGURANÇA =======================

// ------------------------------------------------------------
// ROTAS PROPRIEDADES (ordem correta)
// ------------------------------------------------------------
// LISTAR CATEGORIAS POR CLIENTE
app.get("/propriedades/categorias-por-cliente", async (req, res) => {
  try {
    const { cliente_id } = req.query;
    if (!cliente_id)
      return res.status(400).json({ erro: "cliente_id é obrigatório" });

    const pipeline = [
      { $match: { cliente_id } },
      {
        $group: {
          _id: "$categoria"
        }
      },
      { $sort: { _id: 1 } },
      {
        $project: {
          _id: 0,
          value: "$_id",
          label: {
            $concat: [
              { $toUpper: { $substrCP: ["$_id", 0, 1] } },
              { $substrCP: ["$_id", 1, { $strLenCP: "$_id" }] }
            ]
          }
        }
      }
    ];

    const categorias = await db
      .collection("propriedades")
      .aggregate(pipeline)
      .toArray();

    res.json(categorias);

  } catch (err) {
    console.error("Erro ao buscar categorias:", err);
    res.status(500).json({ erro: "Erro ao buscar categorias" });
  }
});

//===========================CATEGORIAS POR CLIENTE E MUNICIPIO====================
app.get("/propriedades-categorias-municipio", async (req, res) => {
  try {
    const { cliente_id, ibge } = req.query;

    if (!cliente_id)
      return res.status(400).json({ erro: "cliente_id é obrigatório" });

    if (!ibge)
      return res.status(400).json({ erro: "ibge é obrigatório" });

    const pipeline = [
      {
        $match: {
          cliente_id,
          ibge,
          status: "ativo" // ✅ FILTRO ADICIONADO
        }
      },
      {
        $group: {
          _id: "$categoria"
        }
      },
      {
        $project: {
          _id: 0,
          label: {
            $concat: [
              { $toUpper: { $substrCP: ["$_id", 0, 1] } },
              { $substrCP: ["$_id", 1, { $strLenCP: "$_id" }] }
            ]
          },
          value: "$_id"
        }
      },
      { $sort: { label: 1 } }
    ];

    const categorias = await db
      .collection("propriedades")
      .aggregate(pipeline)
      .toArray();

    res.json(categorias);

  } catch (err) {
    console.error("Erro ao buscar categorias:", err);
    res.status(500).json({ erro: "Erro ao buscar categorias" });
  }
});


//===========================CATEGORIAS DE PROPRIEDADES POR CLIENTE E MUNICIPIO====================
app.get("/propriedades-por-categoria-ibge", async (req, res) => {
  try {
    const { categoria, ibge, cliente_id } = req.query;

    if (!categoria || !ibge || !cliente_id) {
      return res.status(400).json({
        erro: "categoria, ibge e cliente_id são obrigatórios"
      });
    }

    const filtro = {
      cliente_id,
      categoria,
      ibge,
      status: "ativo"
    };

    const propriedades = await db
      .collection("propriedades")
      .find(filtro)
      .project({
        _id: 1,
        referencia: 1,
	razao: 1,
        categoria: 1,
        tipo: 1,
	fase: 1,
        valor: 1,
        municipio: 1,
        ibge: 1,
        status: 1
      })
      .toArray();

    res.json(propriedades);

  } catch (err) {
    console.error("Erro propriedades-por-categoria-ibge:", err);
    res.status(500).json({
      erro: "Erro interno ao buscar propriedades"
    });
  }
});

//===========================FASES DE PROPRIEDADES POR CLIENTE E MUNICIPIO====================
app.get("/propriedades-por-fase-ibge", async (req, res) => {
  try {
    const { fase, ibge, cliente_id } = req.query;

    if (!fase || !ibge || !cliente_id) {
      return res.status(400).json({
        erro: "fase, ibge e cliente_id são obrigatórios"
      });
    }

    const filtro = {
      cliente_id,
      fase,
      ibge,
      status: "ativo"
    };

    const propriedades = await db
      .collection("propriedades")
      .find(filtro)
      .project({
        _id: 1,
        referencia: 1,
	razao: 1,
        fase: 1,
        tipo: 1,
        valor: 1,
        municipio: 1,
        ibge: 1,
        status: 1
      })
      .toArray();

    res.json(propriedades);

  } catch (err) {
    console.error("Erro propriedades-por-fase-ibge:", err);
    res.status(500).json({
      erro: "Erro interno ao buscar propriedades"
    });
  }
});


//===========================TIPOS DE PROPRIEDADES POR CLIENTE E MUNICIPIO====================
app.get("/propriedades-por-tipo-ibge", async (req, res) => {
  try {
    const { tipo, ibge, cliente_id } = req.query;

    if (!tipo || !ibge || !cliente_id) {
      return res.status(400).json({
        erro: "tipo, ibge e cliente_id são obrigatórios"
      });
    }

    const filtro = {
      cliente_id,
      tipo,
      ibge,
      status: "ativo"
    };

    const propriedades = await db
      .collection("propriedades")
      .find(filtro)
      .project({
        _id: 1,
        referencia: 1,
	razao: 1,
        categoria: 1,
        tipo: 1,
	fase: 1,
        valor: 1,
        municipio: 1,
        ibge: 1,
        status: 1
      })
      .toArray();

    res.json(propriedades);

  } catch (err) {
    console.error("Erro propriedades-por-tipo-ibge:", err);
    res.status(500).json({
      erro: "Erro interno ao buscar propriedades"
    });
  }
});

// ======================= TIPOS DE PROPRIEDADE POR CLIENTE=======================
app.get("/propriedades/tipos-por-cliente", async (req, res) => {
  try {
    const { cliente_id } = req.query;
    if (!cliente_id)
      return res.status(400).json({ erro: "cliente_id é obrigatório" });

    const pipeline = [
      { $match: { cliente_id } },
      {
        $group: {
          _id: "$tipo"
        }
      },
      {
        $project: {
          _id: 0,
          label: {
            $concat: [
              { $toUpper: { $substrCP: ["$_id", 0, 1] } },
              { $substrCP: ["$_id", 1, { $strLenCP: "$_id" }] }
            ]
          },
          value: "$_id"
        }
      },
      { $sort: { label: 1 } }
    ];

    const tipos = await db
      .collection("propriedades")
      .aggregate(pipeline)
      .toArray();

    res.json(tipos);

  } catch (err) {
    console.error("Erro ao buscar tipos:", err);
    res.status(500).json({ erro: "Erro ao buscar tipos" });
  }
});

// ================= PROPRIEDADES POR TIPO (SEM FILTRO DE STATUS) =================
app.get("/propriedades/por-tipo", async (req, res) => {
  try {
    const { cliente_id, tipo } = req.query;

    if (!cliente_id || !tipo) {
      return res.status(400).json({
        erro: "cliente_id e tipo são obrigatórios"
      });
    }

    const filter = {
      cliente_id: String(cliente_id),
      tipo: tipo.trim()
    };

    const propriedades = await db
      .collection("propriedades")
      .find(filter)
      .sort({ razao: 1 })
      .toArray();

    // ✅ Sempre retorna array (mesmo vazio)
    return res.json(propriedades);

  } catch (err) {
    console.error("Erro /propriedades/por-tipo:", err);
    return res.status(500).json({
      erro: "Erro interno ao buscar propriedades por tipo"
    });
  }
});



//===========================TIPO POR CLIENTE E MUNICIPIO (SOMENTE ATIVOS)====================
app.get("/propriedades/tipos", async (req, res) => {
  try {
    const { cliente_id, municipio } = req.query;

    if (!cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório" });
    }

    // 🧠 Match seguro
    const match = {
      cliente_id: String(cliente_id),
      status: "ativo"
    };

    // municipio é opcional
    if (municipio) {
      match.municipio = municipio;
    }

    const pipeline = [
      { $match: match },
      {
        $group: {
          _id: "$tipo"
        }
      },
      {
        $project: {
          _id: 0,
          label: {
            $concat: [
              { $toUpper: { $substrCP: ["$_id", 0, 1] } },
              { $substrCP: ["$_id", 1, { $strLenCP: "$_id" }] }
            ]
          },
          value: "$_id"
        }
      },
      { $sort: { label: 1 } }
    ];

    const tipos = await db
      .collection("propriedades")
      .aggregate(pipeline)
      .toArray();

    res.json(tipos);

  } catch (err) {
    console.error("Erro ao buscar tipos:", err);
    res.status(500).json({ erro: "Erro ao buscar tipos" });
  }
});

//===========================TIPOS POR CLIENTE E MUNICIPIO====================
app.get("/propriedades-tipos-municipio", async (req, res) => {
  try {
    const { cliente_id, ibge } = req.query;

    if (!cliente_id)
      return res.status(400).json({ erro: "cliente_id é obrigatório" });

    if (!ibge)
      return res.status(400).json({ erro: "ibge é obrigatório" });

    const pipeline = [
      {
        $match: {
          cliente_id,
          ibge,
          status: "ativo" // ✅ FILTRO ADICIONADO
        }
      },
      {
        $group: {
          _id: "$tipo"
        }
      },
      {
        $project: {
          _id: 0,
          label: {
            $concat: [
              { $toUpper: { $substrCP: ["$_id", 0, 1] } },
              { $substrCP: ["$_id", 1, { $strLenCP: "$_id" }] }
            ]
          },
          value: "$_id"
        }
      },
      { $sort: { label: 1 } }
    ];

    const tipos = await db
      .collection("propriedades")
      .aggregate(pipeline)
      .toArray();

    res.json(tipos);

  } catch (err) {
    console.error("Erro ao buscar tipos:", err);
    res.status(500).json({ erro: "Erro ao buscar tipos" });
  }
});


// ======================= FASES DE PROPRIEDADE POR CLIENTE =======================
app.get("/propriedades/fases-por-cliente", async (req, res) => {
  try {
    const { cliente_id } = req.query;
    if (!cliente_id)
      return res.status(400).json({ erro: "cliente_id é obrigatório" });

    const pipeline = [
      { $match: { cliente_id } },
      {
        $group: {
          _id: "$fase"
        }
      },
      {
        $project: {
          _id: 0,
          label: {
            $concat: [
              { $toUpper: { $substrCP: ["$_id", 0, 1] } },
              { $substrCP: ["$_id", 1, { $strLenCP: "$_id" }] }
            ]
          },
          value: "$_id"
        }
      },
      { $sort: { label: 1 } }
    ];

    const fases = await db
      .collection("propriedades")
      .aggregate(pipeline)
      .toArray();

    res.json(fases);

  } catch (err) {
    console.error("Erro ao buscar fases:", err);
    res.status(500).json({ erro: "Erro ao buscar fases" });
  }
});

// ======================= FASES DE PROPRIEDADE POR CLIENTE E MUNICIPIO=======================

app.get("/propriedades-fases-municipio", async (req, res) => {
  try {
    const { cliente_id, ibge } = req.query;

    if (!cliente_id)
      return res.status(400).json({ erro: "cliente_id é obrigatório" });

    if (!ibge)
      return res.status(400).json({ erro: "ibge é obrigatório" });

    const pipeline = [
      {
        $match: {
          cliente_id,
          ibge,
          status: "ativo" // ✅ FILTRO ADICIONADO
        }
      },
      {
        $group: {
          _id: "$fase"
        }
      },
      {
        $project: {
          _id: 0,
          label: {
            $concat: [
              { $toUpper: { $substrCP: ["$_id", 0, 1] } },
              { $substrCP: ["$_id", 1, { $strLenCP: "$_id" }] }
            ]
          },
          value: "$_id"
        }
      },
      { $sort: { label: 1 } }
    ];

    const fases = await db
      .collection("propriedades")
      .aggregate(pipeline)
      .toArray();

    res.json(fases);

  } catch (err) {
    console.error("Erro ao buscar fases:", err);
    res.status(500).json({ erro: "Erro ao buscar fases" });
  }
});



// 1️⃣ LISTAR MUNICÍPIOS ÚNICOS DO CLIENTE
app.get("/propriedades/municipios", async (req, res) => {
  try {
    const { cliente_id } = req.query;
    if (!cliente_id) return res.status(400).json({ erro: "cliente_id é obrigatório na query" });

    const pipeline = [
      { $match: { cliente_id } },
      {
        $group: {
          _id: { uf: "$uf", municipio: "$municipio", ibge: "$ibge" }
        }
      },
      {
        $project: { _id: 0, uf: "$_id.uf", municipio: "$_id.municipio", ibge: "$_id.ibge" }
      },
      { $sort: { uf: 1, municipio: 1 } },
      {
        $project: {
          municipio: { $concat: ["$uf", " - ", "$municipio"] },
          ibge: 1
        }
      }
    ];

    const municipios = await db.collection("propriedades").aggregate(pipeline).toArray();
    res.json(municipios);

  } catch (err) {
    console.error("Erro ao buscar municípios:", err);
    res.status(500).json({ erro: "Erro ao buscar municípios" });
  }
});

// ================= PROPRIEDADES POR FASE + NÍVEL (AGRUPADAS POR CIB) =================

app.get("/propriedades-por-fase", async (req, res) => {

    try {

        const { cliente_id, fase, nivel } = req.query;

        // =====================================================
        // 1. VALIDAÇÕES
        // =====================================================

        if (!cliente_id || !fase || nivel === undefined) {

            return res.status(400).json({
                erro: "cliente_id, fase e nivel são obrigatórios"
            });

        }

        const nivelNum = Number(nivel);

        if (Number.isNaN(nivelNum)) {

            return res.status(400).json({
                erro: "nivel deve ser numérico"
            });

        }


        // =====================================================
        // 2. FILTRO BASE
        // =====================================================

        const filtro = {
            cliente_id: String(cliente_id),
            fase: String(fase)
        };


        // =====================================================
        // 3. REGRA DE PRIVILÉGIO
        // NÍVEL >= 3 → SOMENTE ATIVOS
        // =====================================================

        if (nivelNum >= 3) {

            filtro.status = "ativo";

        }


        // =====================================================
        // 4. CONSULTA AGRUPADA POR CIB
        // =====================================================

        const propriedades = await db
            .collection("propriedades")
            .aggregate([

                // FILTRO
                {
                    $match: filtro
                },

                // ORDENA CIB E REFERÊNCIA
                {
                    $sort: {
                        cib: 1,
                        referencia: 1
                    }
                },

                // CAMPOS DEVOLVIDOS
                {
                    $project: {

                        _id: 1,
                        cliente_id: 1,
                        proprietario_id: 1,

                        // DADOS PRINCIPAIS
                        tipo: 1,
                        fase: 1,
                        categoria: 1,
                        referencia: 1,
                        status: 1,
                        comissao: 1,
                        percentual: 1,
                        vendidos: 1,

                        // TOKENS
                        tokenqtd: 1,
                        tokenresto: 1,
                        tokenrealcor: 1,

                        // CIB E DADOS DA MATRÍCULA
                        cib: 1,
                        cnm: 1,
                        cep: 1,
                        blq: 1,
                        unidade: 1,
                        pavimento: 1,

                        // ENDEREÇO
                        logradouro: 1,
                        numero: 1,
                        complemento: 1,
                        bairro: 1,
                        municipio: 1,
                        uf: 1,
                        ibge: 1

                    }
                },

                // AGRUPAMENTO POR CIB
                {
                    $group: {

                        _id: "$cib",

                        propriedades: {
                            $push: "$$ROOT"
                        }

                    }
                },

                // ORDENA OS GRUPOS POR CIB
                {
                    $sort: {
                        _id: 1
                    }
                }

            ])
            .toArray();


        // =====================================================
        // 5. RETORNO
        // =====================================================

        return res.json(propriedades);


    } catch (err) {

        console.error("Erro propriedades-por-fase:", err);

        return res.status(500).json({
            erro: "Erro interno ao buscar propriedades por fase"
        });

    }

});


// ================= PROPRIEDADES AGRUPADAS POR CATEGORIA E CIB =================

app.get("/categoria-vendedor", async (req, res) => {

    try {

        const { cliente_id, categoria, nivel } = req.query;

        // =====================================================
        // 1. VALIDAÇÕES
        // =====================================================

        if (!cliente_id || !categoria || nivel === undefined) {

            return res.status(400).json({
                erro: "cliente_id, categoria e nivel são obrigatórios"
            });

        }

        const nivelNum = Number(nivel);

        if (Number.isNaN(nivelNum)) {

            return res.status(400).json({
                erro: "nivel deve ser numérico"
            });

        }

        // =====================================================
        // 2. FILTRO BASE
        // =====================================================

        const filtro = {
            cliente_id: String(cliente_id),
            categoria: String(categoria)
        };

        // =====================================================
        // 3. REGRA DE PRIVILÉGIO
        // NÍVEL >= 3 → SOMENTE ATIVOS
        // =====================================================

        if (nivelNum >= 3) {
            filtro.status = "ativo";
        }

        // =====================================================
        // 4. AGRUPAMENTO POR CATEGORIA E CIB
        // =====================================================

        const propriedades = await db
            .collection("propriedades")
            .aggregate([

                // FILTRO
                {
                    $match: filtro
                },

                // ORDENA CATEGORIA, CIB E REFERÊNCIA
                {
                    $sort: {
                        categoria: 1,
                        cib: 1,
                        referencia: 1
                    }
                },

                // CAMPOS DEVOLVIDOS
                {
                    $project: {

                        _id: 1,
                        cliente_id: 1,
                        proprietario_id: 1,

                        // DADOS PRINCIPAIS
                        tipo: 1,
                        fase: 1,
                        categoria: 1,
                        referencia: 1,
                        status: 1,
                        comissao: 1,
                        percentual: 1,
                        vendidos: 1,

                        // TOKENS
                        tokenqtd: 1,
                        tokenresto: 1,
                        tokenrealcor: 1,

                        // CIB E MATRÍCULA
                        cib: 1,
                        cnm: 1,
                        cep: 1,
                        blq: 1,
                        unidade: 1,
                        pavimento: 1,

                        // ENDEREÇO
                        logradouro: 1,
                        numero: 1,
                        complemento: 1,
                        bairro: 1,
                        municipio: 1,
                        uf: 1,
                        ibge: 1

                    }
                },

                // PRIMEIRO AGRUPAMENTO: CATEGORIA + CIB
                {
                    $group: {

                        _id: {
                            categoria: "$categoria",
                            cib: "$cib"
                        },

                        propriedades: {
                            $push: "$$ROOT"
                        }

                    }
                },

                // ORDENA OS GRUPOS POR CATEGORIA E CIB
                {
                    $sort: {
                        "_id.categoria": 1,
                        "_id.cib": 1
                    }
                },

                // SEGUNDO AGRUPAMENTO: CATEGORIA
                {
                    $group: {

                        _id: "$_id.categoria",

                        cibs: {
                            $push: {
                                cib: "$_id.cib",
                                propriedades: "$propriedades"
                            }
                        }

                    }
                },

                // ORDENA AS CATEGORIAS ALFABETICAMENTE
                {
                    $sort: {
                        _id: 1
                    }
                }

            ])
            .toArray();

        // =====================================================
        // 5. RETORNO
        // =====================================================

        return res.json(propriedades);

    } catch (err) {

        console.error("Erro categoria-vendedor:", err);

        return res.status(500).json({
            erro: "Erro interno ao buscar propriedades por categoria"
        });

    }

});

// ================= PROPRIEDADE POR REFERÊNCIA + NÍVEL =================
app.get("/propriedades/por-referencia", async (req, res) => {
  try {
    const { cliente_id, referencia, nivel } = req.query;

    if (!cliente_id || !referencia || nivel === undefined) {
      return res.status(400).json({
        erro: "cliente_id, referencia e nivel são obrigatórios"
      });
    }

    const nivelNum = Number(nivel);
    if (Number.isNaN(nivelNum)) {
      return res.status(400).json({ erro: "nivel deve ser numérico" });
    }

    // 🔍 Busca básica
    const propriedade = await db.collection("propriedades").findOne(
      { cliente_id, referencia },
  {
    projection: {
      _id: 1,
      status: 1,
      municipio: 1,
      ibge: 1
    }
  }
    );

    // ❌ Não encontrou
    if (!propriedade) {
      return res.status(404).json({
        erro: "Propriedade não encontrada"
      });
    }

    // 🔒 Regra de nível
    if (nivelNum >= 3 && propriedade.status !== "ativo") {
      return res.status(403).json({
        erro: "Propriedade bloqueada"
      });
    }

    // ✅ Permitido
    return res.json({
      _id: propriedade._id, // já string
      status: propriedade.status,
      municipio: propriedade.municipio,
      ibge: propriedade.ibge	
    });

  } catch (err) {
    console.error("Erro propriedades/por-referencia:", err);
    res.status(500).json({
      erro: "Erro interno ao buscar propriedade"
    });
  }
});


// 2️⃣ LISTAR TODAS AS PROPRIEDADES DO CLIENTE
app.get("/propriedades-por-cliente", async (req, res) => {
  try {
    const { cliente_id, limit = 1000, sort } = req.query;
    
    if (!cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório na query" });
    }

    let filter = { cliente_id };
    const cursor = db.collection("propriedades").find(filter);

    cursor.limit(parseInt(limit));

    if (sort) {
      const sortFields = sort.split(',').reduce((acc, field) => {
        const [fieldName, order] = field.split(':');
        acc[fieldName] = order === 'desc' ? -1 : 1;
        return acc;
      }, {});
      cursor.sort(sortFields);
    }

    const propriedades = await cursor.toArray();
    res.json(propriedades);

  } catch (err) {
    console.error("Erro ao buscar propriedades:", err);
    res.status(500).json({ erro: "Erro ao buscar propriedades" });
  }
});


// ================= PROPRIEDADES AGRUPADAS POR CIB (PROPRIETÁRIO) =================

app.get("/propriedades-tabela-por-proprietario", async (req, res) => {
    try {

        const { cliente_id, proprietario_id } = req.query;

        if (!cliente_id || !proprietario_id) {
            return res.status(400).json({
                erro: "cliente_id e proprietario_id são obrigatórios"
            });
        }

        const propriedades = await db
            .collection("propriedades")
            .aggregate([

                {
                    $match: {
                        cliente_id: String(cliente_id),
                        proprietario_id: String(proprietario_id)
                    }
                },

                {
                    $sort: {
                        cib: 1,
                        referencia: 1
                    }
                },

                {
                    $project: {
                        _id: 1,
                        proprietario_id: 1,
                        tipo: 1,
                        fase: 1,
                        referencia: 1,
			categoria: 1,
                        status: 1,
                        comissao: 1,
                        percentual: 1,
                        vendidos: 1,
                        tokenqtd: 1,
                        tokenresto: 1,
                        tokenrealcor: 1,
                        logradouro: 1,
                        numero: 1,
                        complemento: 1,
                        bairro: 1,
                        municipio: 1,
                        uf: 1,
                        cib: 1,
                        cnm: 1,
                        cep: 1,
                        blq: 1,
                        unidade: 1,
			pavimento: 1
                    }
                },

                {
                    $group: {
                        _id: "$cib",
                        propriedades: { $push: "$$ROOT" }
                    }
                },

                {
                    $sort: {
                        _id: 1
                    }
                }

            ])
            .toArray();

        return res.json(propriedades);

    } catch (err) {

        console.error("Erro propriedades-tabela-por-proprietario:", err);

        return res.status(500).json({
            erro: "Erro ao buscar propriedades por proprietário."
        });
    }
});

// ================= PROPRIEDADES AGRUPADAS POR CIB (CLIENTE) =================

app.get("/propriedades-tabela-por-cliente", async (req, res) => {
    try {

        const { cliente_id } = req.query;

        if (!cliente_id) {
            return res.status(400).json({
                erro: "cliente_id é obrigatório"
            });
        }

        const propriedades = await db
            .collection("propriedades")
            .aggregate([

                {
                    $match: {
                        cliente_id: String(cliente_id)
                    }
                },

                {
                    $sort: {
                        cib: 1,
                        referencia: 1
                    }
                },

                {
                    $project: {
                        _id: 1,
                        proprietario_id: 1,
                        tipo: 1,
                        fase: 1,
                        razao: 1,
                        status: 1,
                        comissao: 1,
                        percentual: 1,
                        vendidos: 1,
                        tokenqtd: 1,
                        tokenresto: 1,
                        tokenrealcor: 1,
                        logradouro: 1,
                        numero: 1,
                        complemento: 1,
                        bairro: 1,
                        municipio: 1,
                        uf: 1,
                        referencia: 1,
                        cib: 1,
                        cnm: 1,
                        cep: 1,
                        blq: 1,
                        unidade: 1,
			pavimento: 1
                    }
                },

                {
                    $group: {
                        _id: "$cib",
                        propriedades: { $push: "$$ROOT" }
                    }
                },

                {
                    $sort: {
                        _id: 1
                    }
                }

            ])
            .toArray();

        return res.json(propriedades);

    } catch (err) {

        console.error("Erro propriedades-tabela-por-cliente:", err);

        return res.status(500).json({
            erro: "Erro ao buscar propriedades por cliente."
        });
    }
});

// 3️⃣ LISTAR TODAS AS PROPRIEDADES POR MUNICÍPIO
app.get("/propriedades/todas-por-municipio", async (req, res) => {
  try {
    const { ibge, cliente_id } = req.query;

    if (!ibge) return res.status(400).json({ erro: "ibge é obrigatório" });
    if (!cliente_id) return res.status(400).json({ erro: "cliente_id é obrigatório" });

    const propriedades = await db
      .collection("propriedades")
      .find({
        ibge,
        cliente_id,
   })
      .sort({ municipio: 1 })
      .toArray();

    res.json(propriedades);

  } catch (err) {
    console.error("Erro ao buscar propriedades por Município:", err);
    res.status(500).json({ erro: "Erro ao buscar propriedades por Município" });
  }
});

// 3️⃣ LISTAR PROPRIEDADES POR MUNICÍPIO
app.get("/propriedades/municipio", async (req, res) => {
  try {
    const { ibge, cliente_id } = req.query;

    if (!ibge) return res.status(400).json({ erro: "ibge é obrigatório" });
    if (!cliente_id) return res.status(400).json({ erro: "cliente_id é obrigatório" });

    const propriedades = await db
      .collection("propriedades")
      .find({
        ibge,
        cliente_id,
        status: "ativo" // ✅ FILTRO AQUI
      })
      .sort({ municipio: 1 })
      .toArray();

    res.json(propriedades);

  } catch (err) {
    console.error("Erro ao buscar propriedades por Município:", err);
    res.status(500).json({ erro: "Erro ao buscar propriedades por Município" });
  }
});


//====================== LISTAR PROPRIEDADES (dropdown) POR CLIENTE + PROPRIETÁRIO
 
app.get("/propriedades-por-proprietario/dropdown", async (req, res) => {
  try {
    const { cliente_id, proprietario_id } = req.query;

    if (!cliente_id || !proprietario_id) {
      return res.status(400).json({
        ok: false,
        erro: "cliente_id e proprietario_id são obrigatórios"
      });
    }

    const pipeline = [
      {
        $match: { cliente_id, proprietario_id }
      },
      {
        $project: {
          _id: 0,
          label: "$razao",
          value: { $toString: "$_id" }
        }
      },
      { $sort: { label: 1 } }
    ];

    const propriedades = await db
      .collection("propriedades")
      .aggregate(pipeline)
      .toArray();

    return res.json({
      ok: true,
      data: propriedades,
      vazio: propriedades.length === 0 // 🔥 chave
    });

  } catch (err) {
    console.error("Erro ao buscar propriedades:", err);

    return res.status(500).json({
      ok: false,
      erro: "Erro interno ao buscar propriedades"
    });
  }
});

//============================VERIFICAR TOKENS VENDIDOS

app.get("/verificar-tokens-vendidos", async (req, res) => {
  try {
    const { cliente_id, proprietario_id } = req.query;

    if (!cliente_id || !proprietario_id) {
      return res.status(400).json({
        ok: false,
        erro: "cliente_id e proprietario_id são obrigatórios"
      });
    }

    const propriedades = await db.collection("propriedades").find({
      cliente_id: String(cliente_id),
      proprietario_id: String(proprietario_id)
    }).toArray();

    // ✅ NÃO TEM PROPRIEDADES
    if (propriedades.length === 0) {
      return res.json({ ok: true });
    }

    let tokensVendidosTotal = 0;

    for (const p of propriedades) {
      const tokenqtd = Number(p.tokenqtd || 0);
      const tokenresto = Number(p.tokenresto || 0);
      const vendidos = Number(p.vendidos || 0);	
      if (tokenresto < tokenqtd) {
        //tokensVendidosTotal += (tokenqtd - tokenresto);
	tokensVendidosTotal = vendidos;	
      }
    }

    // ❌ EXISTEM TOKENS VENDIDOS
    if (tokensVendidosTotal > 0) {
      return res.json({
        ok: false,
        tokens_vendidos: tokensVendidosTotal
      });
    }

    // ✅ NENHUM TOKEN VENDIDO
    return res.json({ ok: true });

  } catch (err) {
    console.error("💥 Erro verificar tokens:", err);
    return res.status(500).json({
      ok: false,
      erro: "Erro interno ao verificar tokens"
    });
  }
});



// BUSCAR PROPRIEDADE POR CIB (global)
app.get("/propriedades/cib/existe", async (req, res) => {
  try {
    const { cib } = req.query;

    if (!cib) {
      return res.status(400).json({ erro: "cib é obrigatório" });
    }

    const prop = await db.collection("propriedades").findOne({
      cib: cib.trim()
    });

    if (prop) {
      return res.status(200).json({
        existe: true,
        id: prop._id,
        cliente_id: prop.cliente_id
      });
    }

    return res.status(404).json({ existe: false });

  } catch (err) {
    console.error("Erro ao verificar CIB:", err);
    return res.status(500).json({ erro: "Erro ao verificar CIB" });
  }
});

// VERIFICAR SE REFERÊNCIA EXISTE PARA O CLIENTE
app.get("/propriedades/referencia/existe", async (req, res) => {
  try {
    const { referencia, cliente_id } = req.query;

    if (!referencia || !cliente_id) {
      return res.status(400).json({ erro: "referencia e cliente_id são obrigatórios" });
    }

    const existe = await db
      .collection("propriedades")
      .countDocuments(
        {
          referencia: referencia.trim(),
          cliente_id: cliente_id.trim()
        },
        { limit: 1 }
      );

    if (existe > 0) {
      return res.status(200).json({ existe: true });
    }

    return res.status(404).json({ existe: false });

  } catch (err) {
    console.error("Erro ao verificar referência:", err);
    return res.status(500).json({ erro: "Erro ao verificar referência" });
  }
});


// GET LISTAR PROPRIEDADES POR CLIENTE E PROPRIETÁRIO (DADOS COMPLETOS)
app.get("/propriedades-por-proprietario", async (req, res) => {
  try {
    const { cliente_id, proprietario_id } = req.query;

    if (!cliente_id || !proprietario_id) {
      return res.status(400).json({
        erro: "cliente_id e proprietario_id são obrigatórios."
      });
    }

    const propriedades = await db
      .collection("propriedades")
      .find({
        cliente_id: String(cliente_id),
        proprietario_id: String(proprietario_id)
      })
      .toArray();

    // ✅ retorno consistente (array vazio é OK)
    return res.json(propriedades);

  } catch (err) {
    console.error("💥 Erro GET /propriedades-por-proprietario:", err);
    return res.status(500).json({
      erro: "Erro interno ao buscar propriedades."
    });
  }
});



// 5️⃣ ÚLTIMA ROTA — BUSCAR PROPRIEDADE POR ID (sempre por último!)
app.get("/propriedades/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const { cliente_id } = req.query;

    if (!cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório na query" });
    }

    const propriedade = await db.collection("propriedades").findOne({
      _id: id,
      cliente_id
    });

    if (!propriedade) {
      return res.status(404).json({ erro: "Propriedade não encontrada" });
    }

    res.json(propriedade);

  } catch (err) {
    console.error("Erro ao buscar propriedade por ID:", err);
    res.status(500).json({ erro: "Erro ao buscar propriedade por ID" });
  }
});


// =====================================================
// GET - Consultar se CNM já existe
//
// codigo = 0 ou 1:
// - Permite repetir para o mesmo cliente.
// - Exige mesma tipificacao.
// - Exige mesmo proprietario_id.
// - Bloqueia outro cliente.
// - Bloqueia outro proprietário.
// - Se permitido, retorna o primeiro imóvel completo em data.
//
// codigo = 2 ou 3:
// - Bloqueia se CNM existir para qualquer cliente.
//
// RETORNO:
// - data: documento completo SOMENTE quando permitido.
// - bloqueio: identificação do registro que bloqueou.
// =====================================================

app.get("/propriedades/verificar-cnm/:cnm", async (req, res) => {

    try {

        // =====================================================
        // 1. RECEBE E NORMALIZA OS PARÂMETROS
        // =====================================================

        const cnm = String(req.params.cnm || "").trim();

        const codigo = String(req.query.codigo ?? "").trim();

        const cliente_id = String(req.query.cliente_id ?? "").trim();

        const proprietario_id = String(
            req.query.proprietario_id ?? ""
        ).trim();


        console.log("================================");
        console.log("🔎 VERIFICAR CNM");
        console.log("CNM:", cnm);
        console.log("CODIGO:", codigo);
        console.log("CLIENTE_ID:", cliente_id);
        console.log("PROPRIETARIO_ID:", proprietario_id);
        console.log("================================");


        // =====================================================
        // 2. VALIDA CNM
        // =====================================================

        if (!cnm) {

            return res.status(400).json({

                encontrado: false,

                permitido: false,

                repetido: false,

                erro: "cnm é obrigatório"

            });

        }


        // =====================================================
        // 3. VALIDA CÓDIGO
        // =====================================================

        if (!["0", "1", "2", "3"].includes(codigo)) {

            return res.status(400).json({

                encontrado: false,

                permitido: false,

                repetido: false,

                erro: 'codigo deve ser "0", "1", "2" ou "3"'

            });

        }


        // =====================================================
        // 4. VALIDA CLIENTE
        // =====================================================

        if (!cliente_id) {

            return res.status(400).json({

                encontrado: false,

                permitido: false,

                repetido: false,

                erro: "cliente_id é obrigatório"

            });

        }


        // =====================================================
        // 5. VALIDA PROPRIETÁRIO
        // =====================================================

        if (!proprietario_id) {

            return res.status(400).json({

                encontrado: false,

                permitido: false,

                repetido: false,

                erro: "proprietario_id é obrigatório"

            });

        }


        // =====================================================
        // 6. CONSULTA O PRIMEIRO REGISTRO DO CNM
        // =====================================================

        const primeiraPropriedade = await db
            .collection("propriedades")
            .findOne({

                cnm

            });


        // =====================================================
        // 7. CNM NÃO EXISTE
        // =====================================================

        if (!primeiraPropriedade) {

            console.log("✅ CNM NÃO EXISTE");

            return res.json({

                encontrado: false,

                permitido: true,

                repetido: false,

                mensagem: "CNM disponível",

                data: null,

                bloqueio: null

            });

        }


        // =====================================================
        // 8. TIPIFICAÇÃO 0 OU 1
        // =====================================================

        if (Number(codigo) <= 1) {


            // =====================================================
            // 8.1. PROCURA REGISTRO INCOMPATÍVEL
            //
            // BLOQUEIA:
            // - OUTRO CLIENTE
            // - OUTRO PROPRIETÁRIO
            // - OUTRA TIPIFICAÇÃO
            // =====================================================

            const propriedadeBloqueio = await db
                .collection("propriedades")
                .findOne({

                    cnm,

                    $or: [

                        // -----------------------------------------
                        // CNM PERTENCE A OUTRO CLIENTE
                        // -----------------------------------------

                        {

                            cliente_id: {

                                $ne: cliente_id

                            }

                        },


                        // -----------------------------------------
                        // CNM PERTENCE A OUTRO PROPRIETÁRIO
                        // -----------------------------------------

                        {

                            proprietario_id: {

                                $ne: proprietario_id

                            }

                        },


                        // -----------------------------------------
                        // MESMO CLIENTE, TIPIFICAÇÃO DIFERENTE
                        // -----------------------------------------

                        {

                            cliente_id,

                            tipificacao: {

                                $ne: Number(codigo)

                            }

                        }

                    ]

                });


            // =====================================================
            // 8.2. EXISTE REGISTRO INCOMPATÍVEL
            // =====================================================

            if (propriedadeBloqueio) {


                // -----------------------------------------------
                // IDENTIFICA O MOTIVO DO BLOQUEIO
                // -----------------------------------------------

                const outroCliente =
                    String(propriedadeBloqueio.cliente_id) !==
                    cliente_id;


                const outroProprietario =
                    String(propriedadeBloqueio.proprietario_id) !==
                    proprietario_id;


                const outraTipificacao =
                    Number(propriedadeBloqueio.tipificacao) !==
                    Number(codigo);


                let mensagemBloqueio =
                    "CNM não permitido.";


                // -----------------------------------------------
                // PRIORIDADE DO MOTIVO
                // -----------------------------------------------

                if (outroCliente) {

                    mensagemBloqueio =
                        "Este CNM já está cadastrado para outro cliente.";

                } else if (outroProprietario) {

                    mensagemBloqueio =
                        "Este CNM já está cadastrado para outro proprietário.";

                } else if (outraTipificacao) {

                    mensagemBloqueio =
                        "Este CNM já está cadastrado com outra tipificação para este cliente.";

                }


                console.log("================================");
                console.log("❌ CNM BLOQUEADO");
                console.log("MOTIVO:", mensagemBloqueio);
                console.log("REGISTRO:", propriedadeBloqueio._id);
                console.log("CLIENTE EXISTENTE:", propriedadeBloqueio.cliente_id);
                console.log("PROPRIETÁRIO EXISTENTE:", propriedadeBloqueio.proprietario_id);
                console.log("TIPIFICAÇÃO EXISTENTE:", propriedadeBloqueio.tipificacao);
                console.log("================================");


                // -----------------------------------------------
                // RETORNA BLOQUEIO
                // -----------------------------------------------

                return res.json({

                    encontrado: true,

                    permitido: false,

                    repetido: true,

                    mensagem: mensagemBloqueio,

                    data: null,

                    bloqueio: {

                        _id: propriedadeBloqueio._id,

                        cnm: propriedadeBloqueio.cnm,

                        cliente_id: propriedadeBloqueio.cliente_id,

                        proprietario_id:
                            propriedadeBloqueio.proprietario_id,

                        tipificacao:
                            propriedadeBloqueio.tipificacao

                    }

                });

            }


            // =====================================================
            // 8.3. CNM EXISTE, MAS PODE SER REUTILIZADO
            //
            // MESMO CLIENTE
            // MESMO PROPRIETÁRIO
            // MESMA TIPIFICAÇÃO
            // =====================================================

            console.log("================================");
            console.log("✅ CNM PERMITIDO");
            console.log("MESMO CLIENTE");
            console.log("MESMO PROPRIETÁRIO");
            console.log("MESMA TIPIFICAÇÃO");
            console.log("================================");


            return res.json({

                encontrado: false,

                permitido: true,

                repetido: true,

                mensagem:
                    "CNM existente. Inserção permitida para este cliente, proprietário e tipificação.",

                data: primeiraPropriedade,

                bloqueio: null

            });

        }


        // =====================================================
        // 9. TIPIFICAÇÃO 2 OU 3
        //
        // CNM EXISTENTE BLOQUEIA
        // =====================================================

        console.log("================================");
        console.log("❌ CNM BLOQUEADO");
        console.log("TIPIFICAÇÃO 2 OU 3");
        console.log("CNM JÁ EXISTE");
        console.log("================================");


        return res.json({

            encontrado: true,

            permitido: false,

            repetido: true,

            mensagem: "Imóvel já cadastrado",

            data: null,

            bloqueio: {

                _id: primeiraPropriedade._id,

                cnm: primeiraPropriedade.cnm,

                cliente_id: primeiraPropriedade.cliente_id,

                proprietario_id:
                    primeiraPropriedade.proprietario_id,

                tipificacao:
                    primeiraPropriedade.tipificacao

            }

        });


    } catch (err) {

        // =====================================================
        // 10. ERRO
        // =====================================================

        console.error(
            "❌ Erro ao verificar CNM:",
            err
        );


        return res.status(500).json({

            encontrado: false,

            permitido: false,

            repetido: false,

            erro: "Erro ao verificar CNM"

        });

    }

});

// =====================================================
// VERIFICAR DUPLICIDADE DE UNIDADE
// Mesmo CNM + Bloco + Pavimento
// =====================================================

app.post("/propriedades/verificar-unidade", async (req, res) => {
    try {
        const { cnm, blq, unidade } = req.body;

        console.log("================================");
        console.log("🔎 VERIFICAR DUPLICIDADE UNIDADE");
        console.log("CNM:", cnm);
        console.log("BLQ:", blq);
        console.log("UNIDADE:", unidade);
        console.log("================================");

        if (!cnm || blq === undefined || blq === null || unidade === undefined || unidade === null) {
            return res.status(400).json({
                sucesso: false,
                erro: "CNM, bloco e unidade são obrigatórios."
            });
        }

        const cnmLimpo = String(cnm).trim();
        const blqLimpo = String(blq).trim();
        const unidadeNumero = Number(unidade);

        if (!Number.isInteger(unidadeNumero)) {
            return res.status(400).json({
                sucesso: false,
                erro: "A unidade deve ser um número inteiro."
            });
        }

        const db = client.db(process.env.MONGO_DB);

        const duplicidade = await db.collection("propriedades").findOne({
            cnm: cnmLimpo,
            blq: blqLimpo,
            unidade: unidadeNumero
        });

        if (duplicidade) {
            console.log("❌ UNIDADE JÁ CADASTRADA:", duplicidade._id);

            return res.status(200).json({
                sucesso: true,
                encontrado: true,
                permitido: false,
                mensagem: "Unidade já cadastrada.",
                data: {
                    propriedade_id: duplicidade._id,
                    cnm: duplicidade.cnm,
                    blq: duplicidade.blq,
                    unidade: duplicidade.unidade
                }
            });
        }

        console.log("✅ UNIDADE DISPONÍVEL");

        return res.status(200).json({
            sucesso: true,
            encontrado: false,
            permitido: true,
            mensagem: ""
        });

    } catch (erro) {
        console.error("❌ ERRO AO VERIFICAR UNIDADE:", erro);

        return res.status(500).json({
            sucesso: false,
            erro: "Erro interno ao verificar duplicidade da unidade."
        });
    }
});

// =====================================================
// POST - Criar nova propriedade
// =====================================================

app.post("/propriedades", async (req, res) => {

    try {

        const dados = req.body;

        // =====================================================
        // VALIDAÇÃO DO CLIENTE
        // =====================================================

        const cliente_id = String(dados.cliente_id || "").trim();

        if (!cliente_id) {
            return res.status(400).json({
                erro: "cliente_id é obrigatório no body"
            });
        }

        // =====================================================
        // VALIDAÇÃO DO PROPRIETÁRIO
        // =====================================================

        const proprietario_id = String(dados.proprietario_id || "").trim();

        if (!proprietario_id) {
            return res.status(400).json({
                erro: "proprietario_id é obrigatório"
            });
        }

        // =====================================================
        // VALIDAÇÃO DO CNM
        // =====================================================

        const cnm = String(dados.cnm || "").trim();

        if (!cnm) {
            return res.status(400).json({
                erro: "cnm é obrigatório"
            });
        }

        // =====================================================
        // VALIDAÇÃO DA TIPIFICAÇÃO
        // =====================================================

        const tipificacao = Number(dados.tipificacao);

        if (![0, 1, 2, 3].includes(tipificacao)) {
            return res.status(400).json({
                erro: "Tipificação inválida."
            });
        }

        const colecao = db.collection("propriedades");

        // =====================================================
        // VERIFICA SE O CNM JÁ EXISTE
        // =====================================================

        const existentes = await colecao.find({
            cnm: cnm
        }).toArray();

        console.log("================================");
        console.log("🔎 VALIDAÇÃO POST CNM");
        console.log("CNM:", cnm);
        console.log("CLIENTE:", cliente_id);
        console.log("PROPRIETÁRIO:", proprietario_id);
        console.log("TIPIFICAÇÃO:", tipificacao);
        console.log("REGISTROS EXISTENTES:", existentes.length);
        console.log("================================");

        if (existentes.length > 0) {

            // =====================================================
            // TIPIFICAÇÃO 0 OU 1
            // Permite repetição dentro do mesmo cliente.
            // Bloqueia CNM pertencente a outro cliente.
            // =====================================================

            if (tipificacao === 0 || tipificacao === 1) {

                const pertenceOutroCliente = existentes.some(
                    registro =>
                        String(registro.cliente_id || "").trim() !== cliente_id
                );

                if (pertenceOutroCliente) {

                    return res.status(400).json({
                        erro: "Este CNM já está cadastrado para outro cliente."
                    });
                }

                console.log("✅ CNM REPETIDO PERMITIDO PARA O MESMO CLIENTE");
            }

            // =====================================================
            // TIPIFICAÇÃO 2 OU 3
            // Bloqueio global
            // =====================================================

            else {

                return res.status(400).json({
                    erro: "Este CNM já está cadastrado."
                });
            }
        }

        // =====================================================
        // NORMALIZA DADOS
        // =====================================================

        dados._id = String(dados._id || "").trim();
        dados.codigo = String(dados.codigo || "").trim();

        dados.cliente_id = cliente_id;
        dados.proprietario_id = proprietario_id;
        dados.cnm = cnm;
        dados.tipificacao = tipificacao;

        dados.criadoEm = new Date();
        dados.atualizadoEm = new Date();

        // =====================================================
        // INSERT
        // =====================================================

        const resultado = await colecao.insertOne(dados);

        console.log("✅ PROPRIEDADE INSERIDA:", resultado.insertedId);

        return res.json({
            sucesso: true,
            _id: resultado.insertedId,
            mensagem: "Propriedade criada com sucesso"
        });

    } catch (err) {

        console.error("❌ Erro ao criar propriedade:", err);

        if (err.code === 11000) {
            return res.status(400).json({
                erro: "Registro duplicado. Verifique os índices únicos da coleção."
            });
        }

        return res.status(500).json({
            erro: "Erro ao criar propriedade"
        });
    }
});



// PUT - Atualizar propriedades COM verificação de cliente
app.put("/propriedades/:id", async (req, res) => {
  try {
    const id = req.params.id;
    const dados = req.body;
    const { cliente_id } = req.query;
    
    if (!cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório na query" });
    }
    
    const { _id, cliente_id: bodyClienteId, criadoEm, ...camposParaAtualizar } = dados;
    
    camposParaAtualizar.atualizadoEm = new Date();
    
    // ✅ CORREÇÃO: Definir campo único específico
    if (camposParaAtualizar.codigo) {
      const existente = await db.collection("propriedades").findOne({
        codigo: camposParaAtualizar.codigo,
        cliente_id: cliente_id,
        _id: { $ne: id }
      });
      
      if (existente) {
        return res.status(400).json({ erro: "Código já existe neste cliente" });
      }
    }
    
    const resultado = await db.collection("propriedades").updateOne(
      { 
        _id: id,
        cliente_id: cliente_id
      },
      { $set: camposParaAtualizar }
    );
    
    if (resultado.matchedCount === 0) {
      return res.status(404).json({ erro: "Propriedades não encontrada" });
    }
    
    res.json({ 
      sucesso: true, 
      mensagem: "Propriedade atualizada com sucesso"
    });
    
  } catch (err) {
    res.status(500).json({ erro: "Erro ao atualizar propriedades" });
  }
});

// PUT - Atualizar valorcor e tokenrealcor
app.put("/propriedades/:id/valorcor", async (req, res) => {
  try {

    const { id } = req.params;
    const { cliente_id } = req.query;
    const { valorcor, tokenrealcor } = req.body;

    if (!cliente_id) {
      return res.status(400).json({
        erro: "cliente_id é obrigatório na query"
      });
    }

    if (valorcor === undefined || isNaN(Number(valorcor))) {
      return res.status(400).json({
        erro: "valorcor é obrigatório e deve ser numérico"
      });
    }

    if (tokenrealcor === undefined || isNaN(Number(tokenrealcor))) {
      return res.status(400).json({
        erro: "tokenrealcor é obrigatório e deve ser numérico"
      });
    }

    const resultado = await db.collection("propriedades").updateOne(
      {
        _id: String(id),
        cliente_id: String(cliente_id)
      },
      {
        $set: {
          valorcor: Number(valorcor),
          tokenrealcor: Number(tokenrealcor),
          atualizadoEm: new Date()
        }
      }
    );

    if (resultado.matchedCount === 0) {
      return res.status(404).json({
        erro: "Propriedade não encontrada"
      });
    }

    return res.json({
      sucesso: true,
      atualizado: resultado.modifiedCount > 0,
      valorCorrigido: Number(valorcor),
      token_corrigido: Number(tokenrealcor)
    });

  } catch (err) {
    console.error("Erro ao atualizar valorcor:", err);
    return res.status(500).json({
      erro: "Erro ao atualizar valorcor"
    });
  }
});

//========== Atualiza valores de TIN e Dólar

app.put("/propriedades/:id/valorcor-auto", async (req, res) => {
  try {

    const id = req.params.id;
    const { cliente_id } = req.query;

    const {
      valorcor,
      tokenrealcor,
      valortinatual,
      tinbrcor,
      valordolaratual,
      datacotacaoatual,
      valordolarcor
    } = req.body;

    if (!cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório" });
    }

    const novoValor = Number(valorcor);
    const novoToken = Number(tokenrealcor);

    if (isNaN(novoValor) || isNaN(novoToken)) {
      return res.status(400).json({
        erro: "valorcor e tokenrealcor devem ser numéricos"
      });
    }

    const resultado = await db.collection("propriedades").updateOne(
      {
        _id: id,
        cliente_id: cliente_id,
        $expr: {
          $ne: [
            { $trunc: "$valorcor" },
            Math.trunc(novoValor)
          ]
        }
      },
      {
        $set: {
          valorcor: novoValor,
          tokenrealcor: novoToken,
          valortinatual: Number(valortinatual),
          tinbrcor: Number(tinbrcor),
          valordolaratual: Number(valordolaratual),
          datacotacaoatual: datacotacaoatual,
	  valordolarcor: Number(valordolarcor),
          atualizadoEm: new Date()
        }
      }
    );

    return res.json({
      sucesso: true,
      atualizado: resultado.modifiedCount > 0,
      valorCorrigido: novoValor,
      token_corrigido: novoToken,
      valortinatual: Number(valortinatual),
      tinbrcor: Number(tinbrcor),
      valordolaratual: Number(valordolaratual),
      datacotacaoatual: datacotacaoatual,
      valordolarcor: Number(valordolarcor)
    });

  } catch (err) {
    console.error("Erro atualização automática:", err);
    return res.status(500).json({ erro: "Erro interno" });
  }
});


// ================= FUNÇÃO DIFF =================
function detectarMudancas(antes, depois) {

  const ignorar = ["atualizadoEm"]; // campos que não geram histórico

  const mudancas = {};

  const normalizar = (v) =>
    v === undefined || v === null ? null : v;

  for (const chave in depois) {

    if (ignorar.includes(chave)) continue;

    const valorAntes = normalizar(antes[chave]);
    const valorDepois = normalizar(depois[chave]);

    if (JSON.stringify(valorAntes) !== JSON.stringify(valorDepois)) {
      mudancas[chave] = {
        antes: valorAntes,
        depois: valorDepois
      };
    }
  }

  return mudancas;
}

// ================= ROTA =================
app.put("/propriedades/:id", async (req, res) => {

  try {

    const { id } = req.params;
    const { cliente_id, proprietario_id } = req.query;

    if (!cliente_id || !proprietario_id) {
      return res.status(400).json({
        erro: "cliente_id e proprietario_id são obrigatórios."
      });
    }

    const dados = { ...req.body };

    const usuario_id = dados.usuario_id || "sistema";

    // limpa campos proibidos
    delete dados.usuario_id;
    delete dados.tokenresto;
    delete dados.vendidos;
    delete dados.vendas;
    delete dados.atualizadoEm;

    // ================= BUSCA ATUAL =================

    const prop = await db.collection("propriedades").findOne({
      _id: id,
      cliente_id: String(cliente_id),
      proprietario_id: String(proprietario_id)
    });

    if (!prop) {
      return res.status(404).json({
        erro: "Propriedade não encontrada."
      });
    }

    const tokenqtd = Number(prop.tokenqtd) || 0;
    const vendidos = Number(prop.vendidos) || 0;
    const tokens_reservados = Number(prop.tokens_reservados) || 0;

    // ================= TOKENS =================

    let tokens_autorizados = prop.tokens_autorizados;
    let corrigido = false;

    const input_tokens = dados.tokens_autorizados;

    if (input_tokens !== undefined) {

      tokens_autorizados =
        Math.floor(Number(input_tokens) || 0);

      if (tokens_autorizados < vendidos) {
        tokens_autorizados = vendidos;
        corrigido = true;
      }

      if (tokens_autorizados > tokenqtd) {
        tokens_autorizados = tokenqtd;
        corrigido = true;
      }
    }

    // ================= CALCULOS =================

    const tokenresto =
      Math.max(tokens_autorizados - vendidos - tokens_reservados, 0);

    const vendas =
      tokenresto > 0;

    // ================= CAMPOS ATUALIZAR =================

    const camposAtualizar = {

      ...dados,

      tokens_autorizados,
      tokenresto,
      vendas,

      atualizadoEm: new Date()

    };

    // ================= ESTADO FINAL =================

    const depoisCompleto = {
      ...prop,
      ...camposAtualizar
    };

    // ================= DETECTAR MUDANÇAS =================

    const mudancas = detectarMudancas(prop, depoisCompleto);

    // 🔥 DETECTA TENTATIVA (mesmo que valor final seja igual)
    const tentativaAlteracao =
      input_tokens !== undefined &&
      Number(input_tokens) !== Number(prop.tokens_autorizados);

    const houveMudanca =
      tentativaAlteracao || Object.keys(mudancas).length > 0;

    // ================= UPDATE =================

    const resultado = await db.collection("propriedades").updateOne(
      {
        _id: id,
        cliente_id: String(cliente_id),
        proprietario_id: String(proprietario_id)
      },
      {
        $set: camposAtualizar
      }
    );

    if (!resultado.matchedCount) {
      return res.status(404).json({
        erro: "Registro não encontrado para atualização."
      });
    }

    // ================= HISTÓRICO =================

    if (houveMudanca) {

      let evento = ACAO_HISTORICO_PROPRIEDADE.ATUALIZACAO;

      if (corrigido) {
        evento = ACAO_HISTORICO_PROPRIEDADE.CORRECAO_AUTOMATICA;
      }

      const historico = {

        propriedade_id: id,

        cliente_id,
        proprietario_id,

        usuario_id,

        data: new Date(),

        evento,

        // 🔥 DIFERENÇAS REAIS
        mudancas,

        // 🔥 INPUT vs RESULTADO (ESSENCIAL)
        tentativa: {
          tokens_autorizados_input: input_tokens,
          tokens_autorizados_final: tokens_autorizados
        },

        antes: prop,
        depois: depoisCompleto,

        ip: req.ip,
        userAgent: req.headers["user-agent"]

      };

      const insert = await db.collection("historico_propriedades")
        .insertOne(historico);

      console.log("📜 Histórico criado:", insert.insertedId);

    } else {
      console.log("ℹ️ Nenhuma mudança detectada");
    }

    // ================= RESPOSTA =================

    return res.json({

      sucesso: true,

      corrigido,

      tokens_autorizados,
      tokenresto,
      vendidos,

      mensagem: corrigido
        ? "Valores ajustados automaticamente para manter consistência."
        : "Propriedade atualizada com sucesso."

    });

  } catch (erro) {

    console.error("💥 Erro PUT /propriedades/:id:", erro);

    return res.status(500).json({
      erro: "Erro interno ao atualizar propriedade."
    });

  }

});

// ================= ATUALIZAR STATUS DE TODAS AS PROPRIEDADES =================
app.put("/propriedades/status/proprietario/:idpro", async (req, res) => {
  try {
    const { idpro } = req.params;
    const { cliente_id } = req.query;
    const { status } = req.body;

    if (!cliente_id) {
      return res.status(400).json({
        erro: "cliente_id é obrigatório na query."
      });
    }

    if (!status) {
      return res.status(400).json({
        erro: "status é obrigatório no body."
      });
    }

    const resultado = await db.collection("propriedades").updateMany(
      {
        proprietario_id: String(idpro),
        cliente_id: String(cliente_id)
      },
      {
        $set: {
          status,
          atualizadoEm: new Date()
        }
      }
    );

    return res.json({
      sucesso: true,
      mensagem: "Status atualizado em todas as propriedades do proprietário.",
      matched: resultado.matchedCount,
      modificados: resultado.modifiedCount
    });

  } catch (erro) {
    console.error("💥 Erro updateMany status propriedades:", erro);
    return res.status(500).json({
      erro: "Erro interno ao atualizar status das propriedades."
    });
  }
});


// ================= PROPRIEDADES BLOQUEADAS DO CLIENTE =================
app.get("/propriedades/bloqueadas", async (req, res) => {
  try {
    const { cliente_id, limit = 1000 } = req.query;

    if (!cliente_id) {
      return res.status(400).json({
        erro: "cliente_id é obrigatório na query"
      });
    }

    const propriedades = await db
      .collection("propriedades")
      .find({
        cliente_id,
        status: "bloqueado" // ✅ FILTRO PRINCIPAL
      })
      .project({
        _id: 1,
        razao: 1,
        logradouro: 1,
        numero: 1,
        complemento: 1,
        bairro: 1,
        municipio: 1,
        uf: 1
      })
      .limit(parseInt(limit))
      .sort({ razao: 1 })
      .toArray();

    const dropdown = propriedades.map(p => {
      const endereco = [
        p.logradouro,
        p.numero,
        p.complemento,
        p.bairro,
        `${p.municipio}/${p.uf}`
      ]
        .filter(Boolean)
        .join(" - ");

      return {
        label: `${p.razao} - ${endereco}`,
        value: String(p._id)
      };
    });

    res.json(dropdown);

  } catch (err) {
    console.error("Erro ao buscar propriedades bloqueadas:", err);
    res.status(500).json({
      erro: "Erro ao buscar propriedades bloqueadas"
    });
  }
});


// DELETE - Remover propriedades COM verificação de cliente
app.delete("/propriedades/:id", async (req, res) => {
  try {
    const id = req.params.id;
    const { cliente_id } = req.query;
    
    if (!cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório na query" });
    }
    
    const resultado = await db.collection("propriedades").deleteOne({ 
      _id: id,
      cliente_id: cliente_id
    });
    
    if (resultado.deletedCount === 0) {
      return res.status(404).json({ erro: "Propriedade não encontrada" });
    }
    
    res.json({ 
      sucesso: true, 
      mensagem: "Propriedades excluída com sucesso"
    });
    
  } catch (err) {
    res.status(500).json({ erro: "Erro ao remover propriedades" });
  }
});

//========================= DOLAR==========

// GET - Retornar a cotação mais recente
app.get("/cotacoes/ultima", async (req, res) => {
  try {
    const ultima = await db
      .collection("cotacoes")
      .find({})
      .sort({ data: -1 }) // ordena pela mais recente
      .limit(1)
      .toArray();

    if (!ultima.length) {
      return res.status(404).json({ erro: "Nenhuma cotação encontrada" });
    }

    res.json(ultima[0]);

  } catch (err) {
    console.error("Erro ao buscar última cotação:", err);
    res.status(500).json({ erro: "Erro ao buscar última cotação" });
  }
});



// ======================= OPERACOES COM SEGURANÇA =======================

// GET - Listar operacoes APENAS do cliente
app.get("/operacoes", async (req, res) => {
  try {
    const { cliente_id, limit = 1000, sort } = req.query;
    
    if (!cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório na query" });
    }
    
    // ✅ Filtro base por cliente
    let filter = { cliente_id: cliente_id };
    
    const options = {
      limit: parseInt(limit)
    };
    
    // ✅ Ordenação
    if (sort) {
      const sortFields = sort.split(',').reduce((acc, field) => {
        const [fieldName, order] = field.split(':');
        acc[fieldName] = order === 'desc' ? -1 : 1;
        return acc;
      }, {});
      options.sort = sortFields;
    }
    
    const operacoes = await db.collection("operacoes")
      .find(filter, options)
      .toArray();
      
    res.json(operacoes);
  } catch (err) {
    console.error("Erro ao buscar operacoes:", err);
    res.status(500).json({ erro: "Erro ao buscar operacoes" });
  }
});

// GET - Buscar uma operacao por ID COM verificação de cliente
app.get("/operacoes/:id", async (req, res) => {
  try {
    const id = req.params.id;
    const { cliente_id } = req.query;
    
    if (!cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório na query" });
    }
    
    const operacao = await db.collection("operacoes").findOne({ 
      _id: id,
      cliente_id: cliente_id // ✅ Só retorna se pertencer ao cliente
    });
    
    if (!operacao) {
      return res.status(404).json({ erro: "Operacao não encontrada" });
    }
    
    res.json(operacao);
  } catch (err) {
    res.status(500).json({ erro: "Erro ao buscar operacao" });
  }
});

// POST - Criar nova operacao COM validação
app.post("/operacoes", async (req, res) => {
  try {
    const dados = req.body;
    
    // ✅ Validação obrigatória
    if (!dados.cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório no body" });
    }
    
    // ✅ Verifica se código da operação já existe no MESMO cliente
    if (dados.codigo_operacao) {
      const existente = await db.collection("operacoes").findOne({
        codigo_operacao: dados.codigo_operacao,
        cliente_id: dados.cliente_id
      });
      
      if (existente) {
        return res.status(400).json({ 
          erro: "Código da operação já cadastrado para este cliente" 
        });
      }
    }
    
    // ✅ Verifica se transação já existe no MESMO cliente
    if (dados.transacao_id) {
      const existente = await db.collection("operacoes").findOne({
        transacao_id: dados.transacao_id,
        cliente_id: dados.cliente_id
      });
      
      if (existente) {
        return res.status(400).json({ 
          erro: "Transação já cadastrada para este cliente" 
        });
      }
    }
    
    dados.criadoEm = new Date();
    dados.atualizadoEm = new Date();
    
    const resultado = await db.collection("operacoes").insertOne(dados);
    
    res.json({ 
      sucesso: true, 
      _id: resultado.insertedId,
      mensagem: "Operacao criada com sucesso"
    });
    
  } catch (err) {
    res.status(500).json({ erro: "Erro ao criar operacao" });
  }
});

// PUT - Atualizar operacao COM verificação de cliente
app.put("/operacoes/:id", async (req, res) => {
  try {
    const id = req.params.id;
    const dados = req.body;
    const { cliente_id } = req.query;
    
    if (!cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório na query" });
    }
    
    // ✅ Remove campos protegidos
    const { _id, cliente_id: bodyClienteId, criadoEm, ...camposParaAtualizar } = dados;
    
    camposParaAtualizar.atualizadoEm = new Date();
    
    // ✅ Verifica duplicidade de código da operação (se for atualizar)
    if (camposParaAtualizar.codigo_operacao) {
      const codigoExistente = await db.collection("operacoes").findOne({
        codigo_operacao: camposParaAtualizar.codigo_operacao,
        cliente_id: cliente_id,
        _id: { $ne: id } // Exclui a própria operação
      });
      
      if (codigoExistente) {
        return res.status(400).json({ erro: "Código da operação já existe neste cliente" });
      }
    }
    
    // ✅ Verifica duplicidade de transação (se for atualizar)
    if (camposParaAtualizar.transacao_id) {
      const transacaoExistente = await db.collection("operacoes").findOne({
        transacao_id: camposParaAtualizar.transacao_id,
        cliente_id: cliente_id,
        _id: { $ne: id }
      });
      
      if (transacaoExistente) {
        return res.status(400).json({ erro: "Transação já existe neste cliente" });
      }
    }
    
    const resultado = await db.collection("operacoes").updateOne(
      { 
        _id: id,
        cliente_id: cliente_id // ✅ Só atualiza se pertencer ao cliente
      },
      { $set: camposParaAtualizar }
    );
    
    if (resultado.matchedCount === 0) {
      return res.status(404).json({ erro: "Operacao não encontrada" });
    }
    
    res.json({ 
      sucesso: true, 
      mensagem: "Operacao atualizada com sucesso"
    });
    
  } catch (err) {
    res.status(500).json({ erro: "Erro ao atualizar operacao" });
  }
});

// DELETE - Remover operacao COM verificação de cliente
app.delete("/operacoes/:id", async (req, res) => {
  try {
    const id = req.params.id;
    const { cliente_id } = req.query;
    
    if (!cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório na query" });
    }
    
    const resultado = await db.collection("operacoes").deleteOne({ 
      _id: id,
      cliente_id: cliente_id // ✅ Só exclui se pertencer ao cliente
    });
    
    if (resultado.deletedCount === 0) {
      return res.status(404).json({ erro: "Operacao não encontrada" });
    }
    
    res.json({ 
      sucesso: true, 
      mensagem: "Operacao excluída com sucesso"
    });
    
  } catch (err) {
    res.status(500).json({ erro: "Erro ao remover operacao" });
  }
});

//============== FUNÇÃO EXPIRA PENDENTES=================

async function expirarPendentes(db, session) {
  const agora = new Date();

  // =========================
  // 1. BUSCA IDs VENCIDOS
  // =========================
  const vencidas = await db.collection("vendas_tokens")
    .find(
      {
        status: "pending",
        expiresAt: { $lt: agora }
      },
      {
        projection: { _id: 1 },
        session
      }
    )
    .limit(500)
    .toArray();

  if (vencidas.length === 0) return;

  const ids = vencidas.map(v => v._id);

  // =========================
  // 2. EXPIRA (COM REVALIDAÇÃO)
  // =========================
  const result = await db.collection("vendas_tokens").updateMany(
    {
      _id: { $in: ids },
      status: "pending",
      expiresAt: { $lt: agora }
    },
    {
      $set: {
        status: "expired",
        expiredAt: agora
      }
    },
    { session }
  );

  if (result.modifiedCount === 0) return;

  // =========================
  // 3. BUSCA SOMENTE AS EXPIRADAS AGORA
  // =========================
  const expiradasReais = await db.collection("vendas_tokens")
    .find(
      {
        _id: { $in: ids },
        status: "expired",
        expiredAt: agora
      },
      {
        projection: {
          propriedade_id: 1,
          quantidade: 1
        },
        session
      }
    )
    .toArray();

  if (expiradasReais.length === 0) return;

  // =========================
  // 4. AGRUPA
  // =========================
  const agrupado = {};

  for (const v of expiradasReais) {
    if (!agrupado[v.propriedade_id]) {
      agrupado[v.propriedade_id] = 0;
    }
    agrupado[v.propriedade_id] += v.quantidade;
  }

  // =========================
  // 5. DEVOLVE TOKENS
  // =========================
  const ops = Object.entries(agrupado).map(([propId, qtd]) => ({
    updateOne: {
      filter: { _id: propId },
      update: {
        $inc: {
          tokens_reservados: -qtd
        }
      }
    }
  }));

  if (ops.length > 0) {
    await db.collection("propriedades").bulkWrite(ops, { session });
  }

  console.log("🧹 Expiradas:", result.modifiedCount);
}


//===================== EXPIRAR VENDA =====================
app.post("/vendas-tokens/expirar", async (req, res) => {
  const client = req.app.locals.client;
  const db = req.app.locals.db;

  const session = client.startSession();

  try {
    const agora = new Date();

    await session.withTransaction(async () => {

      // =========================
      // 1. BUSCA VENDA (VALIDADA)
      // =========================
      const venda = await db.collection("vendas_tokens").findOne(
        {
          _id: req.body.externalReference,
          status: "pending",
          expiresAt: { $lt: agora } // 🔥 CRÍTICO
        },
        { session }
      );

      if (!venda) return;

      // =========================
      // 2. EXPIRA COM REVALIDAÇÃO
      // =========================
      const result = await db.collection("vendas_tokens").updateOne(
        {
          _id: venda._id,
          status: "pending",
          expiresAt: { $lt: agora }
        },
        {
          $set: {
            status: "expired",
            expiredAt: agora
          }
        },
        { session }
      );

      if (result.modifiedCount === 0) return;

      // =========================
      // 3. DEVOLVE TOKENS
      // =========================
      await db.collection("propriedades").updateOne(
        { _id: venda.propriedade_id },
        {
          $inc: {
            tokens_reservados: -venda.quantidade
          }
        },
        { session }
      );

    });

    return res.json({ ok: true });

  } catch (err) {
    console.error("❌ Erro expirar venda:", err);
    return res.status(500).json({ erro: err.message });

  } finally {
    await session.endSession();
  }
});

// ====================== CRIAR VENDA (ULTRA BLINDADA FINAL COM LIMPEZA) ======================

app.post("/vendas-tokens", async (req, res) => {
  const client = req.app.locals.client;
  const db = req.app.locals.db;

  const session = client.startSession();

  try {

    const {
      externalReference,
      cliente_id,
      usuario_id,
      propriedade_id
    } = req.body;

    const quantidade = Number(req.body.quantidade);
    const valor = Number(req.body.valor);

    // =========================
    // 🔒 VALIDAÇÃO
    // =========================
    if (!externalReference || !propriedade_id) {
      return res.status(400).json({ erro: "dados obrigatórios" });
    }

    if (!Number.isFinite(quantidade) || quantidade <= 0) {
      return res.status(400).json({ erro: "quantidade inválida" });
    }

    if (!Number.isFinite(valor) || valor <= 0) {
      return res.status(400).json({ erro: "valor inválido" });
    }

    const agora = new Date();
    const expiresAt = new Date(Date.now() + 10 * 60000);

    await session.withTransaction(async () => {

      // 🔥 LIMPA EXPIRADAS (MESMA TRANSAÇÃO)
      await expirarPendentes(db, session);

      // =========================
      // 🔒 RESERVA ATÔMICA
      // =========================
      const reserva = await db.collection("propriedades").updateOne(
        {
          _id: propriedade_id,
          $expr: {
            $gte: [
              {
                $subtract: [
                  "$tokens_autorizados",
                  { $add: ["$vendidos", "$tokens_reservados"] }
                ]
              },
              quantidade
            ]
          }
        },
        {
          $inc: {
            tokens_reservados: quantidade
          }
        },
        { session }
      );

      if (reserva.modifiedCount === 0) {
        throw new Error("SALDO_INSUFICIENTE");
      }

      // =========================
      // 📄 INSERT IDEMPOTENTE
      // =========================
      const insertResult = await db.collection("vendas_tokens").updateOne(
        { _id: String(externalReference) },
        {
          $setOnInsert: {
            externalReference,
            cliente_id,
            usuario_id,
            propriedade_id,

            paymentId: null,
            status: "pending",

            quantidade,
            valor,

            createdAt: agora,
            expiresAt,

            paidAt: null,
            expiredAt: null,
            canceledAt: null,

            version: 1
          }
        },
        { upsert: true, session }
      );

      if (insertResult.upsertedCount === 0) {

        // 🔥 rollback da reserva
        await db.collection("propriedades").updateOne(
          { _id: propriedade_id },
          {
            $inc: {
              tokens_reservados: -quantidade
            }
          },
          { session }
        );

        throw new Error("VENDA_JA_EXISTE");
      }

    });

    return res.json({
      ok: true,
      externalReference,
      expiresAt
    });

  } catch (err) {

    if (err.message === "VENDA_JA_EXISTE") {
      return res.json({ ok: true, exists: true });
    }

    if (err.message === "SALDO_INSUFICIENTE") {
      return res.status(400).json({ erro: "Sem saldo disponível" });
    }

    console.error("❌ erro:", err);

    return res.status(500).json({
      erro: err.message || "Erro interno"
    });

  } finally {
    await session.endSession();
  }
});

//=====================VENDAS ATIVAS===================

app.get("/vendas-tokens/ativa/:usuario_id/:propriedade_id", async (req, res) => {
  try {
    const { usuario_id, propriedade_id } = req.params;
    const db = req.app.locals.db;

    const venda = await db.collection("vendas_tokens").findOne(
      {
        usuario_id,
        propriedade_id,
        status: "pending",
        paymentId: null, // 🔥 proteção extra
        expiresAt: { $gt: new Date() } // 🔥 evita expirada
      },
      {
        sort: { createdAt: -1 }
      }
    );

    if (!venda) {
      return res.json({ ok: false });
    }

    return res.json({
      ok: true,
      externalReference: venda.externalReference,
      expiresAt: venda.expiresAt
    });

  } catch (err) {
    console.error("❌ erro buscar ativa:", err);
    return res.status(500).json({ ok: false });
  }
});

//===================== ATUALIZA STATUS VENDAS=========

app.put("/vendas-tokens/status", async (req, res) => {
  try {
    const { paymentId, status } = req.body;

    if (!paymentId || !status) {
      return res.status(400).json({
        erro: "paymentId e status obrigatórios"
      });
    }

    await atualizarStatusVenda(
      req.app.locals.db,
      req.app.locals.client,
      paymentId,
      status
    );

    return res.json({ ok: true });

  } catch (err) {
    console.error("❌ Erro status:", err);
    return res.status(500).json({ erro: err.message });
  }
});

// ====================== BUSCAR VENDA POR EXTERNAL REFERENCE ======================
app.get("/vendas-tokens/:id", async (req, res) => {
  try {
    const id = String(req.params.id);

    const venda = await db.collection("vendas_tokens").findOne({
      _id: id
    });

    if (!venda) {
      return res.status(404).json({
        erro: "Venda não encontrada"
      });
    }

    res.json({
      ok: true,
      externalReference: venda.externalReference,
      status: venda.status,
      quantidade: venda.quantidade,
      valor: venda.valor,
      createdAt: venda.createdAt,
      expiresAt: venda.expiresAt,
      paidAt: venda.paidAt,
      expiredAt: venda.expiredAt,
      canceledAt: venda.canceledAt
    });

  } catch (err) {
    console.error("❌ Erro ao buscar venda:", err);

    res.status(500).json({
      ok: false,
      erro: "Erro interno ao buscar venda"
    });
  }
});

//========================= WEBHOOK=========================
app.post("/vendas-tokens/webhook", async (req, res) => {
  const session = req.app.locals.client.startSession();

  try {
    const { event, payment } = req.body;

    if (!event || !payment) return res.sendStatus(200);

    const paymentId = payment.id;
    const venda_id = payment.externalReference;

    const db = req.app.locals.db;

    await session.withTransaction(async () => {

      const venda = await db.collection("vendas_tokens").findOne(
        { _id: venda_id },
        { session }
      );

      if (!venda) return;

      const agora = new Date();

      // =========================
      // 🔥 BLOQUEIO: PAGAMENTO APÓS EXPIRAÇÃO
      // =========================
      if (new Date(venda.expiresAt) < agora) {

        const result = await db.collection("vendas_tokens").updateOne(
          {
            _id: venda_id,
            status: "pending"
          },
          {
            $set: {
              status: "expired",
              expiredAt: agora
            }
          },
          { session }
        );

        if (result.modifiedCount === 1) {
          await db.collection("propriedades").updateOne(
            { _id: venda.propriedade_id },
            {
              $inc: {
                tokens_reservados: -venda.quantidade
              }
            },
            { session }
          );
        }

        return;
      }

      // =========================
      // ✅ PAGAMENTO CONFIRMADO
      // =========================
      if (event === "PAYMENT_RECEIVED" || event === "PAYMENT_CONFIRMED") {

        const result = await db.collection("vendas_tokens").updateOne(
          {
            _id: venda_id,
            status: "pending",
            paymentId: null
          },
          {
            $set: {
              status: "paid",
              paymentId,
              paidAt: agora
            },
            $inc: {
              version: 1
            }
          },
          { session }
        );

        if (result.modifiedCount === 0) {
          return;
        }

        await db.collection("propriedades").updateOne(
          { _id: venda.propriedade_id },
          {
            $inc: {
              tokens_reservados: -venda.quantidade,
              vendidos: venda.quantidade
            }
          },
          { session }
        );

        return;
      }

      // =========================
      // ⏳ EXPIRADO (ASAAS)
      // =========================
      if (event === "PAYMENT_OVERDUE") {

        const result = await db.collection("vendas_tokens").updateOne(
          {
            _id: venda_id,
            status: "pending"
          },
          {
            $set: {
              status: "expired",
              expiredAt: agora
            }
          },
          { session }
        );

        if (result.modifiedCount === 0) {
          return;
        }

        await db.collection("propriedades").updateOne(
          { _id: venda.propriedade_id },
          {
            $inc: {
              tokens_reservados: -venda.quantidade
            }
          },
          { session }
        );

        return;
      }

    });

    return res.sendStatus(200);

  } catch (err) {
    console.error("❌ webhook erro:", err);
    return res.sendStatus(200);
  } finally {
    await session.endSession();
  }
});

//==================== CANCELAR VENDAS ==================== 

app.post("/vendas-tokens/cancelar", async (req, res) => {
  const session = req.app.locals.client.startSession();

  try {
    const { externalReference } = req.body;

    const db = req.app.locals.db;

    await session.withTransaction(async () => {

      const venda = await db.collection("vendas_tokens").findOne(
        {
          _id: externalReference,
          status: "pending"
        },
        { session }
      );

      if (!venda) {
        return;
      }

      await db.collection("vendas_tokens").updateOne(
        {
          _id: externalReference,
          status: "pending"
        },
        {
          $set: {
            status: "canceled",
            canceledAt: new Date()
          }
        },
        { session }
      );

      await db.collection("propriedades").updateOne(
        {
          _id: venda.propriedade_id
        },
        {
          $inc: {
            tokens_reservados: -venda.quantidade
          }
        },
        { session }
      );

    });

    return res.json({ ok: true });

  } catch (err) {
    console.error("Erro cancelar venda:", err);
    return res.status(500).json({ erro: err.message });

  } finally {
    await session.endSession();
  }
});

// ================= CRIAR PAGAMENTO PIX =================


app.post("/criar-pagamento-pix", async (req, res) => {
  try {
    const {
      externalReference,
      cliente_id,
      propriedade_id,
      valor,
      quantidade
    } = req.body;

    const response = await axios.post(
      "https://api.asaas.com/v3/payments",
      {
        billingType: "PIX",
        value: valor,
        dueDate: new Date(),
        externalReference,
        description: `Compra de ${quantidade} tokens`,
        customer: cliente_id
      },
      {
        headers: {
          "Content-Type": "application/json",
          access_token: process.env.ASAAS_API_KEY
        }
      }
    );

    const paymentId = response.data.id;

    // 🔥 BUSCAR QR CODE
    const pix = await axios.get(
      `https://api.asaas.com/v3/payments/${paymentId}/pixQrCode`,
      {
        headers: {
          access_token: process.env.ASAAS_API_KEY
        }
      }
    );

    return res.json({
      ok: true,
      paymentId,
      qrCode: pix.data.encodedImage,
      payload: pix.data.payload
    });

  } catch (err) {
    console.error("❌ Erro PIX:", err.response?.data || err.message);

    return res.status(500).json({
      erro: "Erro ao gerar PIX"
    });
  }
});

// ========================================
// CRUD PARA MERCADO (PÚBLICO - MOSTRA cliente_id)
// ========================================

// POST - Criar item no mercado (COM cliente_id obrigatório)
app.post("/mercado", async (req, res) => {
  try {
    const dados = req.body;
    
    // ✅ cliente_id OBRIGATÓRIO para identificar o dono da oferta
    if (!dados.cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório" });
    }
    
    const doc = { 
      ...dados,
      criadoEm: new Date(), 
      atualizadoEm: new Date() 
    };
    
    const resultado = await db.collection("mercado").insertOne(doc);
    
    res.json({ 
      ok: true, 
      _id: resultado.insertedId,
      mensagem: "Oferta criada no mercado." 
    });
    
  } catch (erro) {
    res.status(500).json({ ok: false, erro: erro.message });
  }
});

// GET - Listar todas as ofertas do mercado (PÚBLICO - mostra cliente_id)
app.get("/mercado", async (req, res) => {
  try {
    const { limit = 1000, sort, status, cliente_id, token_id } = req.query;
    
    // ✅ Filtros opcionais, mas SEM filtro por padrão (mostra tudo)
    let filter = {};
    
    if (status) filter.status = status;
    if (cliente_id) filter.cliente_id = cliente_id; // Filtro opcional por cliente
    if (token_id) filter.token_id = token_id; // Filtro opcional por token
    
    const options = {
      limit: parseInt(limit)
    };
    
    // Ordenação
    if (sort) {
      const sortFields = sort.split(',').reduce((acc, field) => {
        const [fieldName, order] = field.split(':');
        acc[fieldName] = order === 'desc' ? -1 : 1;
        return acc;
      }, {});
      options.sort = sortFields;
    }
    
    const ofertas = await db.collection("mercado")
      .find(filter, options)
      .toArray();
      
    // ✅ Retorna ofertas de TODOS os clientes com cliente_id visível
    res.json(ofertas);
    
  } catch (erro) {
    res.status(500).json({ ok: false, erro: erro.message });
  }
});

// ✅ NOVA ROTA - Listar APENAS ofertas de um cliente específico
app.get("/mercado/cliente/:cliente_id", async (req, res) => {
  try {
    const { cliente_id } = req.params;
    const { limit = 1000, sort, status } = req.query;
    
    // ✅ Filtro OBRIGATÓRIO por cliente_id
    let filter = { cliente_id: cliente_id };
    
    if (status) filter.status = status;
    
    const options = {
      limit: parseInt(limit)
    };
    
    // Ordenação
    if (sort) {
      const sortFields = sort.split(',').reduce((acc, field) => {
        const [fieldName, order] = field.split(':');
        acc[fieldName] = order === 'desc' ? -1 : 1;
        return acc;
      }, {});
      options.sort = sortFields;
    }
    
    const ofertas = await db.collection("mercado")
      .find(filter, options)
      .toArray();
      
    res.json(ofertas);
    
  } catch (erro) {
    res.status(500).json({ ok: false, erro: erro.message });
  }
});

// GET - Buscar oferta específica no mercado (PÚBLICO - mostra cliente_id)
app.get("/mercado/:id", async (req, res) => {
  try {
    const oferta = await db.collection("mercado").findOne({ _id: req.params.id });
    if (!oferta) return res.status(404).json({ ok: false, erro: "Oferta não encontrada" });
    
    // ✅ Retorna oferta com cliente_id visível
    res.json(oferta);
    
  } catch (erro) {
    res.status(500).json({ ok: false, erro: erro.message });
  }
});

// PUT - Atualizar oferta no mercado (COM verificação de dono)
app.put("/mercado/:id", async (req, res) => {
  try {
    const dados = req.body;
    const { cliente_id } = req.query; // ✅ cliente_id na query para segurança
    
    if (!cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório na query" });
    }
    
    const dadosAtualizacao = { 
      ...dados, 
      atualizadoEm: new Date() 
    };
    
    // ✅ Só permite atualizar ofertas do PRÓPRIO cliente
    const resultado = await db.collection("mercado").updateOne(
      { 
        _id: req.params.id,
        cliente_id: cliente_id // ⚠️ Só atualiza ofertas do próprio cliente
      }, 
      { $set: dadosAtualizacao }
    );
    
    if (resultado.matchedCount === 0) {
      return res.status(404).json({ ok: false, erro: "Oferta não encontrada ou você não é o dono" });
    }
    
    res.json({ ok: true, mensagem: "Oferta atualizada." });
    
  } catch (erro) {
    res.status(500).json({ ok: false, erro: erro.message });
  }
});

// DELETE - Remover oferta do mercado (COM verificação de dono)
app.delete("/mercado/:id", async (req, res) => {
  try {
    const { cliente_id } = req.query; // ✅ cliente_id na query para segurança
    
    if (!cliente_id) {
      return res.status(400).json({ erro: "cliente_id é obrigatório na query" });
    }
    
    // ✅ Só permite excluir ofertas do PRÓPRIO cliente
    const resultado = await db.collection("mercado").deleteOne({ 
      _id: req.params.id,
      cliente_id: cliente_id // ⚠️ Só exclui ofertas do próprio cliente
    });
    
    if (resultado.deletedCount === 0) {
      return res.status(404).json({ ok: false, erro: "Oferta não encontrada ou você não é o dono" });
    }
    
    res.json({ ok: true, mensagem: "Oferta removida." });
    
  } catch (erro) {
    res.status(500).json({ ok: false, erro: erro.message });
  }
});


// ======================= LOGIN =======================
app.post("/users/login", async (req, res) => {

    try {

        const db = req.app.locals.db;

        const { email, cpf, senha, cliente_id } = req.body;

        const emailFormatado = String(email || "")
            .trim()
            .toLowerCase();

        const cpfLimpo = String(cpf || "")
            .replace(/\D/g, "");

        const clienteIdFormatado = String(cliente_id || "").trim();

        console.log("🔐 TENTATIVA DE LOGIN:", {
            email: emailFormatado,
            cpf: cpfLimpo ? cpfLimpo.substring(0, 3) + "..." : "",
            cliente_id: clienteIdFormatado,
            temSenha: !!senha
        });

        // =========================================
        // 1. VALIDAR INPUT
        // =========================================

        if ((!emailFormatado && !cpfLimpo) || !senha) {

            return res.status(400).json({
                ok: false,
                mensagem: "Login e senha são obrigatórios."
            });
        }

        if (emailFormatado && !clienteIdFormatado) {

            return res.status(400).json({
                ok: false,
                mensagem: "Selecione o cliente para acessar."
            });
        }

        // =========================================
        // 2. BUSCAR USUÁRIO
        // =========================================

        let filtro = {};

        if (emailFormatado) {

            filtro = {
                email: emailFormatado,
                cliente_id: clienteIdFormatado
            };

        } else {

            filtro = {
                documento: cpfLimpo
            };

            if (clienteIdFormatado) {
                filtro.cliente_id = clienteIdFormatado;
            }
        }

        console.log("🔎 FILTRO LOGIN:", filtro);

        const usuario = await db.collection("users").findOne(filtro);

        if (!usuario) {

            console.log("❌ USUÁRIO NÃO ENCONTRADO NO CLIENTE");

            return res.json({
                ok: false,
                mensagem: "Usuário não encontrado neste cliente."
            });
        }

        // =========================================
        // 3. VALIDAR SENHA
        // =========================================

        const senhaValida = await bcrypt.compare(
            String(senha),
            usuario.senha
        );

        if (!senhaValida) {

            console.log("❌ SENHA INCORRETA");

            return res.json({
                ok: false,
                mensagem: "Senha incorreta."
            });
        }

        // =========================================
        // 4. BUSCAR CLIENTE RELACIONADO
        // =========================================

        let walletCliente = null;

        if (usuario.cliente_id) {

            const cliente = await db.collection("clientes").findOne(
                {
                    _id: usuario.cliente_id
                },
                {
                    projection: {
                        walletId: 1
                    }
                }
            );

            walletCliente = cliente?.walletId || null;
        }

        // =========================================
        // 5. SUCESSO
        // =========================================

        console.log("✅ LOGIN BEM-SUCEDIDO:", {
            usuario: usuario._id,
            cliente_id: usuario.cliente_id,
            nivel: usuario.nivel
        });

        return res.json({

            ok: true,

            usuario: usuario._id,
            documento: usuario.documento,
            nome: usuario.nome,
            nivel: usuario.nivel,

            cliente_id: usuario.cliente_id,

            proprietario: usuario.proprietario,
            comprador: usuario.comprador,

            wallet_use: usuario.walletId || null,
            wallet_cli: walletCliente,

            mensagem: "Login realizado com sucesso."

        });

    } catch (erro) {

        console.error("❌ ERRO LOGIN:", erro);

        return res.status(500).json({

            ok: false,
            mensagem: erro.message || "Erro interno no servidor."

        });
    }
});


// =====================================================
// CONSULTAR CLIENTES VINCULADOS AO E-MAIL
// =====================================================

app.post("/users/login/clientes", async (req, res) => {

    try {

	console.log("======================================");
console.log("🔎 VERIFICAÇÃO DO BANCO NA ROTA");
console.log("db existe:", !!db);
console.log("req.app.locals.db existe:", !!req.app.locals.db);
console.log("app.locals.db existe:", !!app.locals.db);
console.log("Mesmo app:", req.app === app);
console.log("======================================");

const banco = db || req.app.locals.db;

        // =========================================
        // 1. OBTER CONEXÃO COM MONGODB
        // =========================================

        if (!banco) {
            throw new Error("MongoDB não está disponível na rota.");
        }

        console.log("🔌 BANCO DISPONÍVEL:", !!banco);

        // =========================================
        // 2. VALIDAR E-MAIL
        // =========================================

        const emailFormatado = String(req.body?.email || "")
            .trim()
            .toLowerCase();

        console.log("📧 E-MAIL:", emailFormatado);

        if (!emailFormatado || !emailFormatado.includes("@")) {

            return res.status(400).json({
                ok: false,
                clientes: [],
                mensagem: "Informe um e-mail válido."
            });

        }

        // =========================================
        // 2. BUSCAR USUÁRIOS PELO E-MAIL
        // =========================================

        const usuarios = await banco.collection("users")
            .find(
                {
                    email: emailFormatado
                },
                {
                    projection: {
                        _id: 1,
                        cliente_id: 1,
                        nivel: 1
                    }
                }
            )
            .toArray();

        console.log("👤 USUÁRIOS ENCONTRADOS:", usuarios.length);

        console.log(
            "📋 USUÁRIOS:",
            usuarios.map(u => ({
                usuario_id: u._id,
                cliente_id: u.cliente_id,
                nivel: u.nivel
            }))
        );

        if (!usuarios.length) {

            return res.json({
                ok: false,
                clientes: [],
                mensagem: "E-mail não encontrado."
            });

        }

        // =========================================
        // 3. IDENTIFICAR CLIENTES DISTINTOS
        // =========================================

        const clienteIds = [
            ...new Set(
                usuarios
                    .map(usuario => String(usuario.cliente_id || "").trim())
                    .filter(Boolean)
            )
        ];

        console.log("🏢 CLIENTES ENCONTRADOS:", clienteIds);

        if (!clienteIds.length) {

            return res.json({
                ok: false,
                clientes: [],
                mensagem: "Nenhum cliente vinculado a este usuário."
            });

        }

        // =========================================
// 4. BUSCAR CLIENTES PELOS DOIS IDENTIFICADORES
// =========================================

const documentosClientes = await banco.collection("clientes")
    .find(
        {
            $or: [
                {
                    _id: {
                        $in: clienteIds
                    }
                },
                {
                    cliente_id: {
                        $in: clienteIds
                    }
                }
            ]
        },
        {
            projection: {
                _id: 1,
                cliente_id: 1,
                razao: 1
            }
        }
    )
    .toArray();

console.log(
    "🏢 DOCUMENTOS CLIENTES ENCONTRADOS:",
    documentosClientes.length
);

console.log(
    "📋 CLIENTES LOCALIZADOS:",
    documentosClientes.map(c => ({
        _id: String(c._id),
        cliente_id: String(c.cliente_id || ""),
        razao: c.razao
    }))
);

// =========================================
// 5. ASSOCIAR CADA USUÁRIO AO SEU CLIENTE
// =========================================

const resultado = [];
const clientesJaIncluidos = new Set();

for (const usuario of usuarios) {

    const clienteIdUsuario = String(
        usuario.cliente_id || ""
    ).trim();

    if (!clienteIdUsuario) continue;

    const cliente = documentosClientes.find(c =>
        String(c._id) === clienteIdUsuario ||
        String(c.cliente_id || "") === clienteIdUsuario
    );

    if (!cliente) {

        console.warn(
            "⚠️ CLIENTE NÃO LOCALIZADO PARA USUÁRIO:",
            {
                usuario_id: usuario._id,
                cliente_id: clienteIdUsuario
            }
        );

        continue;
    }

    // EVITAR CLIENTE DUPLICADO
    if (clientesJaIncluidos.has(clienteIdUsuario)) {
        continue;
    }

    clientesJaIncluidos.add(clienteIdUsuario);

    resultado.push({
        cliente_id: clienteIdUsuario,
        razao: cliente.razao || "Cliente sem razão social",
        nivel: usuario.nivel ?? null
    });

}

// =========================================
// 6. VERIFICAR CLIENTES NÃO LOCALIZADOS
// =========================================

const idsRetornados = resultado.map(
    cliente => cliente.cliente_id
);

const idsSemCadastro = clienteIds.filter(
    id => !idsRetornados.includes(id)
);

if (idsSemCadastro.length) {

    console.warn(
        "⚠️ CLIENTES SEM DOCUMENTO CORRESPONDENTE:",
        idsSemCadastro
    );

}

console.log(
    "📥 TOTAL DE CLIENTES PARA LOGIN:",
    resultado.length
);

console.log(
    "📥 RESULTADO LOGIN:",
    resultado
);

        // =========================================
        // 7. RETORNAR
        // =========================================

        return res.json({
            ok: true,
            clientes: resultado,
            mensagem: "Consulta realizada com sucesso."
        });

    } catch (erro) {

        console.error("❌ ERRO CONSULTA CLIENTES LOGIN:");
        console.error(erro);
        console.error(erro.stack);

        return res.status(500).json({
            ok: false,
            clientes: [],
            mensagem: "Erro ao consultar clientes."
        });

    }

});

//=========================HEALTH============================
app.get("/health", (req, res) => res.json({ status: "ok" }));

const PORT = process.env.PORT || 10000;
app.listen(PORT, "0.0.0.0", () => console.log("Servidor rodando na porta", PORT));

export default app;

// =====================================================
// INICIAR SERVIDOR
// =====================================================

startServer();
