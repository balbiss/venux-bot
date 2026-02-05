import "dotenv/config";
import express from "express";
import cors from "cors";
import OpenAI from "openai";
import { createTwoFilesPatch } from "diff";
import { Telegraf, Markup } from "telegraf";
import fs from "fs";
import path from "path";
import QRCode from "qrcode";

let puppeteer;
try {
    puppeteer = (await import("puppeteer")).default;
} catch (e) {
    console.warn("[WARN] Puppeteer não encontrado. Função de screenshot desativada até a instalação completar.");
}

const app = express();
app.use(cors());
app.use(express.json({ limit: "25mb" }));
const PORT = Number(process.env.PORT || 8787);

// Webhook para SyncPay / Pagamentos
app.post("/webhook", (req, res) => {
    const data = req.body;
    log(`[WEBHOOK SYNC] Recebido: ${JSON.stringify(data)}`);

    // SyncPay / Gateway Logic
    // Procuramos pelo ID do Telegram em campos comuns (external_id, reference, ou metadata)
    const chatId = data.external_id || data.reference || data.metadata?.chatId || data.chat_id || data.user_id;
    const status = (data.status || "").toLowerCase();
    const event = (data.event || data.tipo || "").toLowerCase();

    // No SyncPay, o evento de sucesso é "Recebido - Cash in" ou status "paid/confirmed"
    if (chatId && (status === "paid" || status === "confirmed" || status === "completed" || event.includes("cash_in") || event.includes("recebido"))) {
        const session = getSession(chatId);
        session.isVip = true;

        // Adiciona 30 dias de acesso
        const expiry = new Date();
        expiry.setDate(expiry.getDate() + 30);
        session.subscriptionExpiry = expiry.toISOString();

        saveSessions();
        log(`[WEBHOOK] Sucesso! Usuário ${chatId} agora é VIP até ${session.subscriptionExpiry}`);

        // Lógica de Bônus por Indicação (Referral Reward)
        if (session.referredBy) {
            const config = getSystemConfig();
            const referrerId = session.referredBy;
            const referrerSession = getSession(referrerId);
            const refExpiry = new Date(referrerSession.subscriptionExpiry || new Date());
            refExpiry.setDate(refExpiry.getDate() + config.referralDays);
            referrerSession.subscriptionExpiry = refExpiry.toISOString();
            referrerSession.isVip = true;
            saveSessions();
            bot.telegram.sendMessage(referrerId, `🎁 *BÔNUS DE INDICAÇÃO!*\n\nSeu amigo acabou de assinar o plano VIP e você ganhou **${config.referralDays} DIAS EXTRAS** de acesso prêmium. Aproveite!`, { parse_mode: "Markdown" }).catch(() => { });
        }

        // Notificar o usuário via bot
        const msgVip = "🎉 *PAGAMENTO CONFIRMADO!*\n\nSeu acesso mensal ao **Venux Acessor** foi liberado com sucesso. Todos os recursos prêmium estão disponíveis para você agora!\n\n🚀 *Vamos codar?*";
        bot.telegram.sendMessage(chatId, msgVip, { parse_mode: "Markdown" }).catch(e => log(`[ERR] Falha ao enviar msg VIP: ${e.message}`));
    }

    res.status(200).send({ received: true });
});

const DEFAULT_MODEL = process.env.OPENAI_MODEL || "gpt-4o-mini"; // Revertido para mini por estabilidade
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || "";
const GITHUB_TOKEN_ENV = process.env.GITHUB_TOKEN || "";
const TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN || "8207092854:AAHX7wdnTMqeAAmuDcfu8vsUJ5w31CLKkX4";
const SESSIONS_FILE = "sessions.json";
const ADMIN_IDS = [7924857149]; // Seu ID de Administrador

// Sessões - Carregar do arquivo se existir
let sessions = new Map();
function loadSessions() {
    try {
        if (fs.existsSync(SESSIONS_FILE)) {
            const data = JSON.parse(fs.readFileSync(SESSIONS_FILE, "utf-8"));
            sessions = new Map(Object.entries(data));
            console.log(`[LOG] ${sessions.size} sessões carregadas.`);
        }
    } catch (e) { console.error("[ERR] Falha ao carregar sessões:", e.message); }
}
function saveSessions() {
    try {
        const obj = Object.fromEntries(sessions);
        fs.writeFileSync(SESSIONS_FILE, JSON.stringify(obj, null, 2));
    } catch (e) { console.error("[ERR] Falha ao salvar sessões:", e.message); }
}

loadSessions();

function getSession(chatId) {
    const id = String(chatId);
    if (!sessions.has(id)) {
        sessions.set(id, {
            githubToken: "",
            repo: "",
            branch: "main",
            lastProposal: null,
            stage: "START",
            previewUrl: "",
            isVip: false,
            subscriptionExpiry: null,
            lastAppliedProposal: null // Para refinamento
        });
        saveSessions();
    }
    return sessions.get(id);
}

function getSystemConfig() {
    if (!sessions.has("SYSTEM_CONFIG")) {
        sessions.set("SYSTEM_CONFIG", {
            planPrice: 29.90,
            referralDays: 7
        });
        saveSessions();
    }
    return sessions.get("SYSTEM_CONFIG");
}

function log(msg) {
    const logMsg = `[BOT LOG] ${new Date().toLocaleTimeString()} - ${msg}`;
    console.log(logMsg);
    try { fs.appendFileSync("bot.log", logMsg + "\n"); } catch (e) { }
}

function sanitizeJson(input) {
    if (!input) return "{}";
    let cleaned = input.trim();
    // Remove markdown code blocks if present
    if (cleaned.startsWith("```json")) {
        cleaned = cleaned.replace(/^```json\s*/, "").replace(/\s*```$/, "");
    } else if (cleaned.startsWith("```")) {
        cleaned = cleaned.replace(/^```\s*/, "").replace(/\s*```$/, "");
    }
    return cleaned;
}

function checkVip(chatId) {
    const session = getSession(chatId);
    if (!session.isVip) return false;
    if (!session.subscriptionExpiry) return false;
    const expiry = new Date(session.subscriptionExpiry);
    return expiry > new Date();
}

const APEX_BUY_LINK = "https://t.me/seu_bot_vendas?start=mensal"; // Fallback link
const SYNCPAY_CLIENT_ID = "c2687695-57c9-4f3e-8d59-36fbdabb0a44";
const SYNCPAY_CLIENT_SECRET = "42f39fd6-00bc-4f11-96d7-e98e4db9b93a";
const SYNC_BASE_URL = "https://api.syncpayments.com.br"; // URL de Produção oficial
const WEBHOOK_URL = process.env.WEBHOOK_URL || `http://82.29.59.13:${PORT}/webhook`;

async function getSyncPayToken() {
    try {
        const res = await fetch(`${SYNC_BASE_URL}/api/partner/v1/auth-token`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ client_id: SYNCPAY_CLIENT_ID, client_secret: SYNCPAY_CLIENT_SECRET })
        });
        const json = await res.json();
        if (!json.access_token) throw new Error("Falha na autenticação SyncPay");
        return json.access_token;
    } catch (e) {
        log(`[ERR SYNC AUTH] ${e.message}`);
        throw e;
    }
}

async function createSyncPayPix(chatId, amount, name = "Usuario Venux") {
    const token = await getSyncPayToken();
    const res = await fetch(`${SYNC_BASE_URL}/api/partner/v1/cash-in`, {
        method: "POST",
        headers: {
            "Accept": "application/json",
            "Authorization": `Bearer ${token}`,
            "Content-Type": "application/json"
        },
        body: JSON.stringify({
            amount: amount,
            description: `Assinatura Venux Acessor - ID ${chatId}`,
            webhook_url: WEBHOOK_URL,
            external_id: String(chatId),
            client: {
                name: name,
                cpf: "00000000000",
                email: "cliente@vendas.com",
                phone: "00000000000"
            }
        })
    });
    const json = await res.json();
    return json;
}

/** -----------------------------
* GitHub & AI Helpers (Refined)
* ----------------------------- */
async function ghFetchJson(url, { token } = {}) {
    const gitToken = token || GITHUB_TOKEN_ENV;
    const res = await fetch(url, { headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${gitToken}`, "X-GitHub-Api-Version": "2022-11-28" } });
    const text = await res.text();
    if (!res.ok) throw new Error(text || `HTTP ${res.status}`);
    return { data: text ? JSON.parse(text) : null, status: res.status };
}

async function ghFetchWrite(url, method, bodyObj, token) {
    const gitToken = token || GITHUB_TOKEN_ENV;
    const options = {
        method,
        headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${gitToken}`,
            "Content-Type": "application/json",
            "X-GitHub-Api-Version": "2022-11-28"
        }
    };
    if (bodyObj && method !== "GET" && method !== "HEAD") {
        options.body = JSON.stringify(bodyObj);
    }
    const res = await fetch(url, options);
    const text = await res.text();
    if (!res.ok) throw new Error(text || `HTTP ${res.status}`);
    return text ? JSON.parse(text) : null;
}

async function ghGraphql(query, variables, token) {
    const gitToken = token || GITHUB_TOKEN_ENV;
    const res = await fetch("https://api.github.com/graphql", { method: "POST", headers: { Authorization: `Bearer ${gitToken}`, "Content-Type": "application/json" }, body: JSON.stringify({ query, variables }) });
    const json = await res.json();
    if (json.errors) throw new Error(json.errors[0].message);
    return json.data;
}

function parseRepo(input) {
    const s = (input || "").trim();
    if (s.includes("github.com/")) {
        const u = new URL(s);
        const parts = u.pathname.split("/").filter(Boolean);
        return { owner: parts[0], repo: parts[1].replace(/\.git$/i, "") };
    }
    const parts = s.split("/").filter(Boolean);
    if (parts.length !== 2) throw new Error("Use owner/repo");
    return { owner: parts[0], repo: parts[1] };
}

function rankPathsByPrompt(paths, prompt) {
    const p = (prompt || "").toLowerCase();
    const keywords = p.split(/\s+/).filter(w => w.length > 2);
    const allowExt = /\.(tsx|ts|jsx|js|css|html|sql)$/i;

    // Mapeamento de termos comuns para arquivos prováveis
    const pageMap = {
        "login": ["login", "auth", "signin"],
        "cor": ["style", "tailwind", "index.css", "app.css"],
        "botão": ["button", "ui", "login", "index"],
        "nome": ["index", "app", "layout", "navbar", "sidebar"],
        "imobiai": ["index", "app", "layout", "navbar", "sidebar", "logo"],
        "inovavew": ["index", "app", "layout", "navbar", "sidebar", "logo"],
        "tabela": ["table", "list", "data", "supabase", "migrations"],
        "banco": ["supabase", "migrations", "schema", "database", "sql"],
        "database": ["supabase", "migrations", "sql"],
        "chart": ["recharts", "dashboard", "stats"],
        "ui": ["components/ui", "shadcn"]
    };

    return paths
        .filter(file => allowExt.test(file))
        .map(file => {
            let score = 0;
            const x = file.toLowerCase();
            keywords.forEach(k => {
                if (x.includes(k)) score += 20;
                for (const [key, files] of Object.entries(pageMap)) {
                    if (k.includes(key) && files.some(f => x.includes(f))) score += 15;
                }
            });
            if (x.includes("supabase/migrations/")) score += 25;
            if (x.includes("src/components/ui/")) score += 15;
            if (x.includes("src/pages/")) score += 10;
            if (x.includes("src/components/")) score += 8;
            if (x.endsWith("App.tsx") || x.endsWith("Index.tsx") || x.endsWith("index.html")) score += 5;
            return { file, score };
        })
        .sort((a, b) => b.score - a.score)
        .slice(0, 15)
        .map(x => x.file);
}

async function takeScreenshot(url) {
    if (!puppeteer) throw new Error("Puppeteer não está pronto.");
    log(`Capturando screenshot de: ${url}`);
    const browser = await puppeteer.launch({ headless: "new", args: ["--no-sandbox", "--disable-setuid-sandbox"] });
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1280, height: 800 });
        await page.goto(url, { waitUntil: "networkidle2", timeout: 45000 });
        return await page.screenshot({ type: "png" });
    } finally {
        await browser.close();
    }
}

/** -----------------------------
* AI AI Core Logic (Vision + Strategy)
* ----------------------------- */
async function handleAiAction({ repoInput, branch, prompt, ghToken, action = "PROPOSE", imageUrl = null }) {
    const { owner, repo } = parseRepo(repoInput);
    const client = new OpenAI({ apiKey: OPENAI_API_KEY });

    log(`[${action}] Usuário pediu: "${prompt}" em ${owner}/${repo}`);

    // 1. Context Gathering
    const treeUrl = `https://api.github.com/repos/${owner}/${repo}/git/ref/heads/${encodeURIComponent(branch)}`;
    const ref = await ghFetchJson(treeUrl, { token: ghToken });
    const fullTree = await ghFetchJson(`https://api.github.com/repos/${owner}/${repo}/git/trees/${ref.data.object.sha}?recursive=1`, { token: ghToken });
    const paths = fullTree.data.tree.filter(x => x.type === "blob").map(x => x.path);

    const selected = rankPathsByPrompt(paths, prompt);
    if (!selected.includes("package.json") && paths.includes("package.json")) {
        selected.push("package.json");
    }

    const fields = selected.map((p, i) => `f${i}: object(expression: "${branch}:${p}") { __typename ... on Blob { text } }`);
    const query = `query($owner: String!, $repo: String!) { repository(owner: $owner, name: $repo) { ${fields.join("\n")} } }`;
    const data = await ghGraphql(query, { owner, repo }, ghToken);
    const files = selected.map((p, i) => ({ path: p, content: data.repository[`f${i}`]?.text || "" }));
    const fileBlock = files.map(f => `### FILE: ${f.path}\n${f.content}\n---`).join("\n\n");

    const systemPrompt = `Você é o Venux Design Lite, IA focada em UI limpa.
REGRAS RÁPIDAS:
1. Use componentes Shadcn/UI sempre que possível.
2. Evite estilos padrão do navegador (botões cinzas, bordas grossas).
3. Cores: Use Zinc (cinza) e Violet (destaque). Nada de azul/verde padrão.
4. Animações: Se pedido "movimento", use \`framer-motion\` ou classes \`animate-in\`.
5. Dependências: Se usar lib nova, lembre de citar no package.json.
STACK: Vite, React, Tailwind, Supabase.`;

    const formatPrompt = action === "STRATEGY"
        ? "Retorne JSON: { \"strategy\": \"Explicação curta\", \"filesToChange\": [\"caminhos\"] }"
        : "Retorne JSON: { \"commitMessage\": \"msg\", \"changes\": [{ \"path\": \"x\", \"newContent\": \"completo\" }], \"notes\": \"n\" }";

    const userContent = [{ type: "text", text: `PEDIDO: ${prompt} \n\nCONTEXTO: \n${fileBlock} \n\n${formatPrompt} ` }];
    if (imageUrl) {
        userContent.push({ type: "image_url", image_url: { url: imageUrl } });
    }

    const resp = await client.chat.completions.create({
        model: DEFAULT_MODEL,
        messages: [{ role: "system", content: systemPrompt }, { role: "user", content: userContent }],
        response_format: { type: "json_object" }
    });

    const rawContent = resp.choices[0].message.content;
    const cleanContent = sanitizeJson(rawContent);

    log(`[${action}] RAW AI OUTPUT(Sanitized): ${cleanContent.substring(0, 500)}...`);

    let result;
    try {
        result = JSON.parse(cleanContent);
    } catch (e) {
        log(`[ERR JSON] Falha ao parsear: ${e.message} `);
        throw new Error("A IA retornou um código inválido. Tente novamente.");
    }

    log(`[${action}] AI respondeu(Type: ${typeof result})`);

    if (!result || typeof result !== "object") {
        log(`[ERR INVALID] Resultado inválido: ${JSON.stringify(result)} `);
        throw new Error("A IA retornou um formato inválido. Tente novamente.");
    }

    if (action === "PROPOSE" && (!result.changes || !result.commitMessage)) {
        throw new Error("A IA não conseguiu gerar o código para esta solicitação. Tente ser mais específico.");
    }

    // Se for um refinamento, adicionar contexto visual ao log
    if (prompt.includes("FEEDBACK")) log(`[REFINE] Processando feedback iterativo...`);

    return result;
}

/** -----------------------------
* Telegram Bot
* ----------------------------- */
const bot = new Telegraf(TELEGRAM_TOKEN);

// Proteção Global contra quedas
bot.catch((err, ctx) => {
    log(`[TELEGRAF ERR] ${err.message} `);
    try { ctx.reply("⚠️ Ocorreu um erro interno, mas os motores continuam ligados! Tente novamente."); } catch (e) { }
});

function safeAnswer(ctx) {
    try { ctx.answerCbQuery().catch(() => { }); } catch (e) { }
}

bot.start(async (ctx) => {
    const session = getSession(ctx.chat.id);
    const isVip = checkVip(ctx.chat.id);

    if (isVip) {
        if (!session.githubToken) {
            ctx.reply("👋 Bem-vindo de volta, *VIP*!\n\nVocê já tem acesso liberado. Para começar a usar as funções premium, envie seu *GitHub Personal Access Token*:", { parse_mode: "Markdown" });
            session.stage = "WAITING_FOR_TOKEN";
            saveSessions();
        } else {
            ctx.reply(`🚀 * Acesso VIP Ativo! * \n\nRepo: ${session.repo || "Nenhum"} \n\nO que vamos construir hoje ? `, { parse_mode: "Markdown" });
        }
    } else {
        // Lógica de Indicação (Referral)
        const startPayload = ctx.message.text.split(" ")[1];
        if (startPayload && startPayload.startsWith("ref_")) {
            const referrerId = startPayload.replace("ref_", "");
            if (referrerId !== String(ctx.chat.id)) {
                session.referredBy = referrerId;
                saveSessions();
                log(`[REF] Usuário ${ctx.chat.id} indicado por ${referrerId} `);
            }
        }

        const config = getSystemConfig();
        const welcomeMsg = `🤖 * Venux Acessor - Seu Assistente de Elite Lovable *\n\n` +
            `Transforme seus projetos Lovable com o poder da IA avançada!\n\n` +
            `🚀 * O que você terá no Plano VIP:*\n` +
            `• 🗄️ ** Supabase Expert:** Criamos suas tabelas e SQL na hora.\n` +
            `• 🎨 ** UI Auditor:** Elevamos seu design para o padrão Apple / SaaS Premium.\n` +
            `• 🕒 ** Máquina do Tempo:** Restaure qualquer versão do seu projeto.\n` +
            `• 🐞 ** Auto - Debug:** Cole o erro e nós consertamos o código para você.\n\n` +
            `💳 * Assinatura Mensal:* Apenas ** R$ ${config.planPrice.toFixed(2).replace('.', ',')}**\n` +
            `💎 * Comece agora e leve seu desenvolvimento para o próximo nível.* `;

        ctx.reply(welcomeMsg, {
            parse_mode: "Markdown",
            ...Markup.inlineKeyboard([
                [Markup.button.callback(`🚀 EU QUERO ACESSO VIP - R$ ${config.planPrice.toFixed(2).replace('.', ',')} `, "gen_pix_mensal")],
                [Markup.button.callback("📖 Ver Comandos", "help_menu")]
            ])
        });
    }
});

bot.action("help_menu", (ctx) => {
    safeAnswer(ctx);
    showHelp(ctx);
});

function showHelp(ctx) {
    const menu = `📖 * Central de Comando - Venux Acessor *

🌟 * Meus Super - Poderes:*
        1️⃣ ** Supabase Expert:** Crio tabelas e SQL automáticos.
2️⃣ ** Debug Mode:** Colo o erro e eu conserto o código.
3️⃣ ** UI Auditor:** Refaço seu design para o padrão Premium.
4️⃣ ** Consultor:** Explico como qualquer parte do código funciona.
5️⃣ ** Documentador:** Crio READMEs profissionais.

🤖 * Como interagir:*
• Escreva sua ideia ou envie um print para eu analisar.
• Termine sua frase com '?' para apenas tirar dúvidas.

🚀 * Novas Funções Prêmium:*
• 📂 ** Templates:** Comece projetos do zero com 1 clique.
• 📖 ** README Pro:** Documentação completa automática.
• 🛡️ ** Auditoria:** Check de segurança Supabase e SEO.
• 🌍 ** Tradutor:** Traduza seu site inteiro em segundos.

🪄 * Ações Rápidas:* `;

    ctx.reply(menu, {
        parse_mode: "Markdown",
        ...Markup.inlineKeyboard([
            [Markup.button.callback("🪄 Gerar Prompt Lovable", "cmd_prompt"), Markup.button.callback("📸 Ver Preview", "cmd_preview")],
            [Markup.button.callback("📂 Projetos Rápidos", "cmd_templates"), Markup.button.callback("📖 Gerar README", "cmd_readme")],
            [Markup.button.callback("🛡️ Auditoria Supabase", "cmd_audit"), Markup.button.callback("🌍 Traduzir Site", "cmd_translate")],
            [Markup.button.callback("🕒 Máquina do Tempo", "cmd_history"), Markup.button.callback("🚀 Status do Site", "cmd_deploy")],
            [Markup.button.callback("⏪ Desfazer Último", "cmd_revert"), Markup.button.callback("📁 Meus Projetos", "cmd_repos")],
            [Markup.button.callback("🎁 Indicar e Ganhar", "cmd_invite"), Markup.button.callback("🔑 Mudar Token", "cmd_token")]
        ])
    });
}

// Função compartilhada para listar repos
async function listUserRepos(ctx) {
    const session = getSession(ctx.chat.id);
    if (!session.githubToken) return ctx.reply("❌ Você ainda não configurou seu GitHub Token. Use /token primeiro.");
    ctx.reply("📁 Carregando seus projetos do GitHub...");
    try {
        const { data } = await ghFetchJson("https://api.github.com/user/repos?sort=updated&per_page=10", { token: session.githubToken });
        const buttons = data.map(r => [Markup.button.callback(r.full_name, `select_repo:${r.full_name} `)]);
        ctx.reply("📁 Selecione um projeto:", Markup.inlineKeyboard(buttons));
    } catch (e) { ctx.reply(`❌ Erro ao listar repos: ${e.message} `); }
}

// Função compartilhada para Revert
async function revertLastCommit(ctx) {
    const session = getSession(ctx.chat.id);
    if (!session.repo) return ctx.reply("❌ Sem projeto ativo.");
    ctx.reply("⏪ Revertendo última alteração...");
    try {
        const { owner, repo } = parseRepo(session.repo);
        const ref = await ghFetchJson(`https://api.github.com/repos/${owner}/${repo}/git/ref/heads/main`, { token: session.githubToken });
        const commit = await ghFetchJson(`https://api.github.com/repos/${owner}/${repo}/git/commits/${ref.data.object.sha}`, { token: session.githubToken });
        await ghFetchWrite(`https://api.github.com/repos/${owner}/${repo}/git/refs/heads/main`, "PATCH", { sha: commit.data.parents[0].sha, force: true }, session.githubToken);
        ctx.reply("✅ Revertido com sucesso!");
    } catch (e) { ctx.reply(`❌ Erro ao reverter: ${e.message}`); }
}

// Função compartilhada para Máquina do Tempo (Snapshots)
async function listSnapshots(ctx) {
    const session = getSession(ctx.chat.id);
    if (!session.repo) return ctx.reply("❌ Selecione um projeto primeiro.");
    ctx.reply("🕒 Acessando a Máquina do Tempo... (Snapshots)");
    try {
        const { owner, repo } = parseRepo(session.repo);
        const { data } = await ghFetchJson(`https://api.github.com/repos/${owner}/${repo}/commits?per_page=10`, { token: session.githubToken });

        const buttons = data.map(c => {
            const date = new Date(c.commit.author.date).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
            const msg = c.commit.message.length > 25 ? c.commit.message.substring(0, 22) + "..." : c.commit.message;
            return [Markup.button.callback(`${date} - ${msg}`, `restore_sha:${c.sha}`)];
        });

        ctx.reply(`🕒 *Snapshots de ${repo}*\n\nSelecione um ponto no tempo para restaurar o projeto completo:`, {
            parse_mode: "Markdown",
            ...Markup.inlineKeyboard(buttons)
        });
    } catch (e) { ctx.reply(`❌ Erro ao listar histórico: ${e.message}`); }
}

// --- COMANDOS ---
bot.command("help", (ctx) => showHelp(ctx));
bot.command("menu", (ctx) => showHelp(ctx));
bot.command("convidar", (ctx) => showInvite(ctx));

bot.command("plano", (ctx) => {
    const session = getSession(ctx.chat.id);
    const isVip = checkVip(ctx.chat.id);
    let msg = "💳 *Seu Plano Venux Acessor*\n\n";

    if (isVip) {
        const expiry = new Date(session.subscriptionExpiry).toLocaleDateString("pt-BR");
        msg += `✅ *STATUS:* VIP ATIVO\n📅 *VALIDADE:* ${expiry}\n\nVocê tem acesso ilimitado! 🚀`;
        ctx.reply(msg, { parse_mode: "Markdown" });
    } else {
        const config = getSystemConfig();
        msg += `❌ *STATUS:* INATIVO / FREE\n\nAssine o plano mensal por apenas *R$ ${config.planPrice.toFixed(2).replace('.', ',')}* e libere todas as funções prêmium!\n\nClique abaixo para gerar seu Pix:`;
        ctx.reply(msg, {
            parse_mode: "Markdown",
            ...Markup.inlineKeyboard([
                [Markup.button.callback("💎 Gerar Pix de Pagamento", "gen_pix_mensal")]
            ])
        });
    }
});

bot.command("token", (ctx) => {
    getSession(ctx.chat.id).stage = "WAITING_FOR_TOKEN";
    ctx.reply("🔑 Envie seu novo GitHub Token:");
});

bot.command("id", (ctx) => ctx.reply(`🆔 Seu Chat ID: \`${ctx.chat.id}\``, { parse_mode: "Markdown" }));

bot.command("validade", (ctx) => {
    const session = getSession(ctx.chat.id);
    const isVip = checkVip(ctx.chat.id);
    if (isVip) {
        const expiry = new Date(session.subscriptionExpiry).toLocaleDateString("pt-BR");
        ctx.reply(`📅 Sua assinatura VIP é válida até: *${expiry}*`, { parse_mode: "Markdown" });
    } else {
        ctx.reply("❌ Você ainda não possui uma assinatura VIP ativa. Use /plano para assinar.");
    }
});

// AUXILIAR: Fetch no GitHub com Auth
async function gitHubFetch(url, options = {}) {
    const headers = {
        "Authorization": `Bearer ${options.token}`,
        "Accept": "application/vnd.github.v3+json",
        "User-Agent": "Lovable-Agent-Bot"
    };
    const res = await fetch(url, { headers });
    if (!res.ok) {
        throw new Error(`GitHub API Error: ${res.status} ${res.statusText}`);
    }
    const data = await res.json();
    return { data }; // Formato esperado pelo runAuditSafe (data.content)
}

// 🛡️ AUDITORIA SUPABASE & SEGURANÇA
async function runAuditSafe(session) {
    if (!session.repo || !session.githubToken) throw new Error("Configure o repositório (`/start`) e o token (`/token`) primeiro.");

    const { owner, repo } = parseRepo(session.repo);
    const report = [];
    report.push(`🔍 *RELATÓRIO DE AUDITORIA* para ${owner}/${repo}\n`);

    // 1. Dependency Check
    try {
        const pkgData = await gitHubFetch(`https://api.github.com/repos/${owner}/${repo}/contents/package.json`, { token: session.githubToken });
        const pkgContent = Buffer.from(pkgData.data.content, 'base64').toString('utf-8');
        const pkg = JSON.parse(pkgContent);
        const deps = { ...pkg.dependencies, ...pkg.devDependencies };

        const criticalLibs = ["framer-motion", "clsx", "tailwind-merge", "lucide-react", "@radix-ui/react-slot"];
        const missing = criticalLibs.filter(lib => !deps[lib]);

        if (missing.length > 0) {
            report.push(`🚨 *DEPENDÊNCIAS AUSENTES (Risco de Quebra):*`);
            missing.forEach(lib => report.push(`❌ ${lib}`));

            report.push(`\n🛠️ **COMO CORRIGIR:**`);
            report.push(`1. Rode no terminal:\n\`npm install ${missing.join(" ")}\``);
            report.push(`2. Ou peça para sua IA:\n\`Instale as dependências: ${missing.join(", ")}\``);
        } else {
            report.push(`✅ Dependências Críticas: OK`);
        }
    } catch (e) {
        report.push(`⚠️ Não foi possível ler package.json: ${e.message}`);
    }

    report.push("");

    // 2. Security Check (RLS)
    try {
        const treeUrl = `https://api.github.com/repos/${owner}/${repo}/git/trees/main?recursive=1`;
        const treeData = await gitHubFetch(treeUrl, { token: session.githubToken });
        const migrations = treeData.data.tree.filter(f => f.path.startsWith("supabase/migrations/") && f.path.endsWith(".sql"));

        if (migrations.length === 0) {
            report.push(`ℹ️ Nenhuma migração Supabase encontrada.`);
        } else {
            let rlsIssues = 0;
            // Checar apenas os ultimos 3 arquivos para ser rapido
            const recent = migrations.slice(-3);

            for (const file of recent) {
                const fileData = await gitHubFetch(`https://api.github.com/repos/${owner}/${repo}/contents/${file.path}`, { token: session.githubToken });
                const content = Buffer.from(fileData.data.content, 'base64').toString('utf-8');

                // Se cria tabela mas nao ativa RLS
                if (content.includes("CREATE TABLE") && !content.includes("ENABLE ROW LEVEL SECURITY")) {
                    report.push(`⚠️ Potencial Falha de Segurança em: \`${file.path.split('/').pop()}\`\n(Tabela criada sem RLS explícito)`);
                    rlsIssues++;
                }
            }
            if (rlsIssues > 0) {
                report.push(`\n🛡️ **COMO CORRIGIR (RLS):**`);
                report.push(`Peça para sua IA:\n\`Ative o RLS (Row Level Security) em todas as tabelas criadas nas migrações recentes e crie policies de acesso para authenticated users.\``);
            } else {
                report.push(`✅ Verificação de Segurança (RLS): OK`);
            }
        }
    } catch (e) {
        report.push(`⚠️ Erro ao verificar segurança: ${e.message}`);
    }

    return report.join("\n");
}

bot.command("audit", async (ctx) => {
    const session = getSession(ctx.chat.id);
    if (!checkVip(ctx.chat.id)) return ctx.reply("🔒 Recurso exclusivo para assinantes VIP.");

    ctx.reply("🕵️‍♂️ Iniciando auditoria completa... analisando repositório...");
    try {
        const analysis = await runAuditSafe(session);
        ctx.replyWithMarkdown(analysis);
    } catch (e) {
        ctx.reply(`❌ Erro na auditoria: ${e.message}`);
    }
});

bot.command("id", (ctx) => {
    ctx.reply(`🆔 *Seu ID:* \`${ctx.chat.id}\`\n\nEnvie este número para o administrador ativar seu VIP.`, { parse_mode: "Markdown" });
});

bot.command("admin", (ctx) => {
    if (!ADMIN_IDS.includes(ctx.chat.id)) return; // Silencioso para não-admins

    const totalUsers = sessions.size;
    const vipUsers = Array.from(sessions.values()).filter(s => {
        if (!s.isVip || !s.subscriptionExpiry) return false;
        return new Date(s.subscriptionExpiry) > new Date();
    }).length;

    const config = getSystemConfig();
    const msg = `👑 *Painel Administrativo*\n\n` +
        `📊 *Estatísticas:*\n` +
        `• Total de Usuários: ${totalUsers}\n` +
        `• VIPs Ativos: ${vipUsers}\n\n` +
        `⚙️ *Configurações Atuais:*\n` +
        `• Preço do Plano: R$ ${config.planPrice.toFixed(2).replace('.', ',')}\n` +
        `• Bônus Indicação: ${config.referralDays} dias\n\n` +
        `O que deseja fazer?`;

    ctx.reply(msg, {
        parse_mode: "Markdown",
        ...Markup.inlineKeyboard([
            [Markup.button.callback("🎁 Dar VIP Manual", "admin_pre_give_vip")],
            [Markup.button.callback("📢 Enviar Aviso Geral", "admin_pre_broadcast")],
            [Markup.button.callback("💰 Mudar Preço", "admin_pre_price"), Markup.button.callback("🎁 Mudar Dias Ref", "admin_pre_ref_days")]
        ])
    });
});

bot.action("admin_pre_price", (ctx) => {
    if (!ADMIN_IDS.includes(ctx.chat.id)) return;
    getSession(ctx.chat.id).stage = "ADMIN_WAITING_FOR_PRICE";
    ctx.reply("💰 Digite o novo valor do plano (Ex: 19.90):");
    safeAnswer(ctx);
});

bot.action("admin_pre_ref_days", (ctx) => {
    if (!ADMIN_IDS.includes(ctx.chat.id)) return;
    getSession(ctx.chat.id).stage = "ADMIN_WAITING_FOR_REF_DAYS";
    ctx.reply("🎁 Digite a nova quantidade de dias extras por indicação (Ex: 15):");
    safeAnswer(ctx);
});

bot.action("admin_pre_give_vip", (ctx) => {
    if (!ADMIN_IDS.includes(ctx.chat.id)) return;
    getSession(ctx.chat.id).stage = "ADMIN_WAITING_FOR_VIP_ID";
    ctx.reply("🆔 Digite o Chat ID do usuário que deseja tornar VIP:");
});

bot.action("admin_pre_broadcast", (ctx) => {
    if (!ADMIN_IDS.includes(ctx.chat.id)) return;
    getSession(ctx.chat.id).stage = "ADMIN_WAITING_FOR_BROADCAST";
    ctx.reply("📢 Digite a mensagem que deseja enviar para TODOS os usuários:");
});

bot.command("preview", (ctx) => {
    const input = ctx.message.text.split(" ")[1];
    if (!input) return ctx.reply("❌ Use: /preview <URL>");
    const session = getSession(ctx.chat.id);
    session.previewUrl = input.trim();
    saveSessions();
    ctx.reply(`✅ URL de preview definida: ${session.previewUrl}`);
});

bot.command("revert", (ctx) => revertLastCommit(ctx));
bot.command("meus_projetos", (ctx) => listUserRepos(ctx));
bot.command("historico", (ctx) => listSnapshots(ctx));

bot.action(/select_repo:(.+)/, (ctx) => {
    const session = getSession(ctx.chat.id);
    session.repo = ctx.match[1];
    session.stage = "READY";
    saveSessions();
    ctx.editMessageText(`✅ Projeto ativo: ${session.repo}. O que deseja fazer?`);
    safeAnswer(ctx);
});

bot.action("cmd_plano", (ctx) => {
    safeAnswer(ctx);
    const session = getSession(ctx.chat.id);
    const isVip = checkVip(ctx.chat.id);
    const config = getSystemConfig();
    if (isVip) {
        const expiry = new Date(session.subscriptionExpiry).toLocaleDateString("pt-BR");
        return ctx.reply(`✅ Você é VIP! Validade: ${expiry}`);
    }
    return ctx.reply(`💳 Assine o plano mensal (R$ ${config.planPrice.toFixed(2).replace('.', ',')}) e libere tudo!`, Markup.inlineKeyboard([
        [Markup.button.callback("💎 Gerar Pix agora", "gen_pix_mensal")]
    ]));
});

bot.action("gen_pix_mensal", async (ctx) => {
    safeAnswer(ctx);
    const config = getSystemConfig();
    ctx.reply("⏳ Gerando seu Pix VIP... aguarde.");
    try {
        const amount = config.planPrice;
        const pixRes = await createSyncPayPix(ctx.chat.id, amount, ctx.from.first_name);

        if (pixRes.pix_code) {
            const qrBuffer = await QRCode.toBuffer(pixRes.pix_code);
            let msg = "💎 *ASSINATURA VIP VENUX*\n\n";
            msg += `💰 *Valor:* R$ ${amount.toFixed(2).replace('.', ',')}\n`;
            msg += `📄 *Plano:* Mensal (Acesso Total)\n\n`;
            msg += `👇 *Copia e Cola (Clique para copiar):*\n\n\`${pixRes.pix_code}\`\n\n`;
            msg += `📸 *Ou escaneie o QRCode acima!*\n\n`;
            msg += `💡 *Aviso:* Após o pagamento, o bot será liberado **automaticamente** em segundos.`;

            await ctx.replyWithPhoto({ source: qrBuffer }, {
                caption: msg,
                parse_mode: "Markdown"
            });
        } else {
            throw new Error(pixRes.message || "Erro na API da SyncPay");
        }
    } catch (e) {
        log(`[ERR PIX] ${e.message}`);
        ctx.reply(`❌ Erro ao gerar Pix: ${e.message}. Tente novamente em instantes.`);
    }
});

bot.action("apply_commit", async (ctx) => {
    const session = getSession(ctx.chat.id);
    if (!session.lastProposal) return ctx.answerCbQuery("Nada para aplicar.");

    ctx.editMessageText("🚀 Aplicando no GitHub... aguarde.");
    try {
        const { owner, repo } = parseRepo(session.repo);
        const proposal = session.lastProposal;

        for (const change of proposal.changes) {
            const blob = await ghFetchWrite(`https://api.github.com/repos/${owner}/${repo}/git/blobs`, "POST", { content: change.newContent, encoding: "utf-8" }, session.githubToken);
            change.sha = blob.sha;
        }

        const ref = await ghFetchJson(`https://api.github.com/repos/${owner}/${repo}/git/ref/heads/main`, { token: session.githubToken });
        const tree = await ghFetchWrite(`https://api.github.com/repos/${owner}/${repo}/git/trees`, "POST", {
            base_tree: ref.data.object.sha,
            tree: proposal.changes.map(c => ({ path: c.path, mode: "100644", type: "blob", sha: c.sha }))
        }, session.githubToken);

        const commit = await ghFetchWrite(`https://api.github.com/repos/${owner}/${repo}/git/commits`, "POST", {
            message: proposal.commitMessage,
            tree: tree.sha,
            parents: [ref.data.object.sha]
        }, session.githubToken);

        await ghFetchWrite(`https://api.github.com/repos/${owner}/${repo}/git/refs/heads/main`, "PATCH", { sha: commit.sha }, session.githubToken);

        session.lastAppliedProposal = proposal;
        session.lastProposal = null;
        saveSessions();

        ctx.reply("✅ *Alteração Aplicada com Sucesso!* 🚀\n\nAlgo não ficou como você esperava? Clique em **Refinar** para pedir um ajuste ou **Undo** para voltar.", {
            parse_mode: "Markdown",
            ...Markup.inlineKeyboard([
                [Markup.button.callback("🔄 Refinar / Melhorar", "cmd_refine")],
                [Markup.button.callback("⏪ Desfazer (Undo)", "apply_undo")],
                [Markup.button.callback("🔙 Menu Principal", "help_menu")]
            ])
        });

        if (session.previewUrl) {
            setTimeout(async () => {
                try {
                    const img = await takeScreenshot(session.previewUrl);
                    ctx.replyWithPhoto({ source: img }, { caption: "📸 Resultado após o commit (Preview Atualizado)" });
                } catch (e) { log(`[ERR SCREENSHOT] ${e.message}`); }
            }, 50000);
        }
    } catch (e) {
        log(`[ERR COMMIT] ${e.message}`);
        ctx.reply(`❌ Erro ao aplicar: ${e.message}`);
    }
});

bot.action("cmd_refine", (ctx) => {
    const session = getSession(ctx.chat.id);
    if (!session.lastAppliedProposal) return ctx.answerCbQuery("Sem histórico para refinar.");
    session.stage = "WAITING_FOR_REFINE";
    ctx.reply("🔄 *Modo de Ajuste Ativo*\n\nMe diga o que você não gostou ou o que eu devo mudar nessa alteração específica (ex: 'Deixe o texto maior', 'Mude a cor de fundo'). Eu vou ajustar o código agora mesmo!", { parse_mode: "Markdown" });
    safeAnswer(ctx);
});

bot.action("apply_undo", async (ctx) => {
    safeAnswer(ctx);
    return revertLastCommit(ctx);
});

// Handlers do Menu Imperial (/help)
bot.action("cmd_prompt", (ctx) => {
    if (!checkVip(ctx.chat.id)) {
        return ctx.reply("❌ *Acesso Restrito*\n\nEssa função é exclusiva para assinantes. Use /plano para assinar.", { parse_mode: "Markdown" });
    }
    getSession(ctx.chat.id).stage = "WAITING_FOR_PROMPT_IDEA";
    ctx.reply("✨ Me diga sua ideia para o prompt Lovable:");
    safeAnswer(ctx);
});

bot.action("cmd_preview", async (ctx) => {
    const session = getSession(ctx.chat.id);
    if (!session.previewUrl) {
        ctx.reply("❌ URL de preview não definida. Use /preview <URL> primeiro.");
    } else {
        ctx.reply("📸 Gerando print do preview...");
        try {
            const img = await takeScreenshot(session.previewUrl);
            ctx.replyWithPhoto({ source: img }, { caption: `✅ Preview Atual: ${session.previewUrl}` });
        } catch (e) { ctx.reply(`❌ Erro: ${e.message}`); }
    }
    safeAnswer(ctx);
});

bot.action("cmd_revert", (ctx) => {
    safeAnswer(ctx);
    return revertLastCommit(ctx);
});

bot.action("cmd_history", (ctx) => {
    if (!checkVip(ctx.chat.id)) {
        return ctx.reply("❌ *Acesso Restrito*\n\nA Máquina do Tempo é exclusiva para assinantes. Use /plano para assinar.", { parse_mode: "Markdown" });
    }
    safeAnswer(ctx);
    return listSnapshots(ctx);
});

bot.action(/restore_sha:(.+)/, async (ctx) => {
    if (!checkVip(ctx.chat.id)) {
        return ctx.reply("❌ *Acesso Restrito*", { parse_mode: "Markdown" });
    }
    const sha = ctx.match[1];
    const session = getSession(ctx.chat.id);
    ctx.editMessageText(`🕒 Restaurando snapshot [${sha.substring(0, 7)}]...`);
    try {
        const { owner, repo } = parseRepo(session.repo);
        await ghFetchWrite(`https://api.github.com/repos/${owner}/${repo}/git/refs/heads/main`, "PATCH", { sha: sha, force: true }, session.githubToken);
        ctx.reply(`✅ *Sucesso!* Projeto restaurado para a versão [${sha.substring(0, 7)}].\n\nLembre-se: o Lovable pode levar 1-2 minutos para atualizar o visual.`);
    } catch (e) { ctx.reply(`❌ Erro na restauração: ${e.message}`); }
    safeAnswer(ctx);
});

bot.action("cmd_repos", (ctx) => {
    safeAnswer(ctx);
    return listUserRepos(ctx);
});

bot.action("cmd_plano", (ctx) => {
    safeAnswer(ctx);
    const session = getSession(ctx.chat.id);
    const isVip = checkVip(ctx.chat.id);
    if (isVip) {
        const expiry = new Date(session.subscriptionExpiry).toLocaleDateString("pt-BR");
        return ctx.reply(`✅ Você é VIP! Validade: ${expiry}`);
    }
    return ctx.reply("💳 Clique abaixo para assinar o plano mensal (R$ 29,90):", Markup.inlineKeyboard([
        [Markup.button.callback("💎 Gerar Pix agora", "gen_pix_mensal")]
    ]));
});

bot.action("gen_pix_mensal", async (ctx) => {
    safeAnswer(ctx);
    const config = getSystemConfig();
    ctx.reply("⏳ Gerando seu Pix... aguarde um instante.");
    try {
        const pixRes = await createSyncPayPix(ctx.chat.id, config.planPrice, ctx.from.first_name);
        if (pixRes.pix_code) {
            let msg = "✨ *Pagamento Gerado!*\n\n";
            msg += `💰 *Valor:* R$ ${config.planPrice.toFixed(2).replace('.', ',')}\n`;
            msg += `📄 *Descrição:* Assinatura Mensal Venux\n\n`;
            msg += `👇 *Copia e Cola:*\n\n\`${pixRes.pix_code}\`\n\n`;
            msg += `💡 *Instruções:* Copie o código acima e pague no app do seu banco. O bot será liberado **automaticamente** em alguns segundos após o pagamento!`;

            ctx.replyWithMarkdown(msg);
        } else {
            throw new Error(pixRes.message || "Erro desconhecido ao gerar Pix");
        }
    } catch (e) {
        ctx.reply(`❌ Erro ao gerar Pix: ${e.message}. Por favor, tente novamente em instantes.`);
    }
});

bot.action("cmd_token", (ctx) => {
    getSession(ctx.chat.id).stage = "WAITING_FOR_TOKEN";
    ctx.reply("🔑 Envie seu novo GitHub Token:");
    safeAnswer(ctx);
});

// 📂 PROJETOS RÁPIDOS (TEMPLATES)
bot.action("cmd_templates", (ctx) => {
    safeAnswer(ctx);
    const msg = `📂 *Biblioteca de Templates Venux*\n\nSelecione um ponto de partida para seu projeto. Eu gerarei o prompt mestre e a estrutura necessária:`;
    ctx.reply(msg, {
        parse_mode: "Markdown",
        ...Markup.inlineKeyboard([
            [Markup.button.callback("📊 SaaS Dashboard (Premium)", "tpl_saas")],
            [Markup.button.callback("🛍️ E-commerce Moderno", "tpl_shop")],
            [Markup.button.callback("🏠 Imobiliária / CRM", "tpl_crm")],
            [Markup.button.callback("🔙 Voltar ao Menu", "help_menu")]
        ])
    });
});

bot.action(/tpl_(.+)/, async (ctx) => {
    const tpl = ctx.match[1];
    safeAnswer(ctx);
    let prompt = "";
    if (tpl === "saas") prompt = "Crie um Dashboard SaaS premium com modo escuro (Zinc), sidebar lateral, gráficos de receita (Recharts), tabela de usuários e integração com Supabase Auth.";
    if (tpl === "shop") prompt = "Crie uma loja virtual moderna com grid de produtos, carrinho funcional, filtros por categoria, busca e checkout responsivo usando Shadcn/UI.";
    if (tpl === "crm") prompt = "Crie um sistema de CRM imobiliário com listagem de imóveis, filtros de mapa, página de detalhes e formulário de lead integrado ao Supabase.";

    ctx.reply("🪄 Gerando prompt mestre do template...");
    // Mesma lógica do WAITING_FOR_PROMPT_IDEA
    const client = new OpenAI({ apiKey: OPENAI_API_KEY });
    const resp = await client.chat.completions.create({
        model: DEFAULT_MODEL,
        messages: [
            { role: "system", content: "Você é um especialista em Lovable. Gere um prompt detalhado e técnico em português." },
            { role: "user", content: `Expanda este template em um prompt profissional: ${prompt}` }
        ]
    });
    ctx.reply(`✅ *Template Pronto!*\n\nCopie e cole este prompt no Lovable:\n\n\`\`\`\n${resp.choices[0].message.content}\n\`\`\``, { parse_mode: "Markdown" });
});

// 📖 GERAR README PRO
bot.action("cmd_readme", async (ctx) => {
    if (!checkVip(ctx.chat.id)) return ctx.reply("❌ Prêmium apenas.");
    const session = getSession(ctx.chat.id);
    if (!session.repo) return ctx.reply("❌ Escolha um projeto.");
    safeAnswer(ctx);
    ctx.reply("📖 Analisando seu projeto para gerar o README...");

    try {
        const res = await handleAiAction({
            repoInput: session.repo,
            branch: "main",
            prompt: "Gere um arquivo README.md profissional e completo para este projeto, com descrição, funcionalidades, tecnologias e guia de instalação. Retorne apenas o objeto de mudança para o README.md.",
            ghToken: session.githubToken,
            action: "PROPOSE"
        });
        session.lastProposal = res;
        ctx.reply(`✅ README gerado para: *${res.commitMessage}*\n\nClique abaixo para salvar no GitHub:`, {
            parse_mode: "Markdown",
            ...Markup.inlineKeyboard([[Markup.button.callback("🚀 Aplicar no GitHub", "apply_commit")]])
        });
    } catch (e) { ctx.reply(`❌ Erro: ${e.message}`); }
});

// 🎁 INDICAR E GANHAR
function showInvite(ctx) {
    const config = getSystemConfig();
    const inviteLink = `https://t.me/O_NOME_DO_SEU_BOT?start=ref_${ctx.chat.id}`;
    const msg = `🎁 *Programa de Indicações Venux*\n\n` +
        `Convide seus amigos e ganhe benefícios!\n\n` +
        `🔗 *Seu link único:* \n\`${inviteLink}\`\n\n` +
        `💡 Ao convidar um amigo que assine o Plano VIP, você ganha **${config.referralDays} dias extras** na sua assinatura automaticamente!`;
    ctx.reply(msg, { parse_mode: "Markdown" });
}
bot.action("cmd_invite", (ctx) => {
    safeAnswer(ctx);
    showInvite(ctx);
});

// 🛡️ AUDITORIA SUPABASE & SEGURANÇA
bot.action("cmd_audit", async (ctx) => {
    if (!checkVip(ctx.chat.id)) return ctx.reply("❌ Prêmium apenas.");
    const session = getSession(ctx.chat.id);
    if (!session.repo) return ctx.reply("❌ Escolha um projeto.");
    safeAnswer(ctx);
    ctx.reply("🛡️ Auditando segurança do Supabase e arquitetura...");
    try {
        const res = await handleAiAction({
            repoInput: session.repo,
            branch: "main",
            prompt: "Analise o projeto em busca de vulnerabilidades de segurança (especialmente Supabase RLS), erros de lógica no banco e sugerir melhorias de performance. Se houver falhas, gere o SQL ou código de correção.",
            ghToken: session.githubToken,
            action: "PROPOSE"
        });
        session.lastProposal = res;
        ctx.reply(`🛡️ *Relatório de Auditoria:*\n\n${res.notes}\n\nDeseja aplicar as correções sugeridas?`, {
            parse_mode: "Markdown",
            ...Markup.inlineKeyboard([[Markup.button.callback("✅ Aplicar Correções", "apply_commit"), Markup.button.callback("❌ Descartar", "cancel_code")]])
        });
    } catch (e) { ctx.reply(`❌ Erro: ${e.message}`); }
});

// 🌍 TRADUTOR DE SITE
bot.action("cmd_translate", (ctx) => {
    if (!checkVip(ctx.chat.id)) return ctx.reply("❌ Prêmium apenas.");
    getSession(ctx.chat.id).stage = "WAITING_FOR_LANG";
    ctx.reply("🌍 Para qual idioma você deseja traduzir o site inteiro? (Ex: Inglês, Espanhol, Francês)");
    safeAnswer(ctx);
});

// 📊 PERFORMANCE & SEO
bot.action("cmd_audit_seo", async (ctx) => {
    if (!checkVip(ctx.chat.id)) return ctx.reply("❌ Prêmium apenas.");
    const session = getSession(ctx.chat.id);
    if (!session.repo) return ctx.reply("❌ Escolha um projeto.");
    safeAnswer(ctx);
    ctx.reply("📊 Analisando SEO e Performance das telas...");
    try {
        const res = await handleAiAction({
            repoInput: session.repo,
            branch: "main",
            prompt: "Analise o projeto focado em SEO e Performance. Verifique Meta Tags, Alt de imagens, semântica HTML e tempos de carregamento teóricos. Proponha melhorias no código (index.html e componentes).",
            ghToken: session.githubToken,
            action: "PROPOSE"
        });
        session.lastProposal = res;
        ctx.reply(`📊 *Análise de Performance:*\n\n${res.notes}`, {
            parse_mode: "Markdown",
            ...Markup.inlineKeyboard([[Markup.button.callback("🚀 Aplicar Otimização", "apply_commit")]])
        });
    } catch (e) { ctx.reply(`❌ Erro: ${e.message}`); }
});
// Re-mapeando o botão de auditoria para incluir SEO
bot.action("cmd_audit", (ctx) => {
    safeAnswer(ctx);
    ctx.reply("🔍 O que você deseja auditar?", Markup.inlineKeyboard([
        [Markup.button.callback("🛡️ Segurança Supabase", "cmd_audit_security")],
        [Markup.button.callback("📊 SEO & Performance", "cmd_audit_seo")]
    ]));
});
bot.action("cmd_audit_security", async (ctx) => { /* Mesma lógica do cmd_audit anterior */
    const session = getSession(ctx.chat.id);
    safeAnswer(ctx);
    ctx.reply("🛡️ Auditando segurança do Supabase...");
    try {
        const res = await handleAiAction({
            repoInput: session.repo,
            branch: "main",
            prompt: "Analise o projeto focado em segurança Supabase (RLS, Migrations, Secrets). Gere correções se necessário.",
            ghToken: session.githubToken,
            action: "PROPOSE"
        });
        session.lastProposal = res;
        ctx.reply(`🛡️ *Auditoria de Segurança:*\n\n${res.notes}`, { parse_mode: "Markdown", ...Markup.inlineKeyboard([[Markup.button.callback("✅ Aplicar", "apply_commit")]]) });
    } catch (e) { ctx.reply(`❌ Erro: ${e.message}`); }
});

// 🚀 STATUS DO SITE (DEPLOYMENT)
bot.action("cmd_deploy", async (ctx) => {
    const session = getSession(ctx.chat.id);
    if (!session.repo) return ctx.reply("❌ Escolha um projeto.");
    safeAnswer(ctx);
    ctx.reply("🚀 Consultando status dos servidores de deploy...");
    try {
        const { owner, repo } = parseRepo(session.repo);
        const { data: deploys } = await ghFetchJson(`https://api.github.com/repos/${owner}/${repo}/deployments?per_page=1`, { token: session.githubToken });

        if (!deploys || deploys.length === 0) return ctx.reply("ℹ️ Nenhuma informação de deploy encontrada para este repositório.");

        const dep = deploys[0];
        const { data: statuses } = await ghFetchJson(`https://api.github.com/repos/${owner}/${repo}/deployments/${dep.id}/statuses?per_page=1`, { token: session.githubToken });

        const status = statuses && statuses.length > 0 ? statuses[0].state : "Desconhecido";
        const env = dep.environment || "Produção";
        const date = new Date(dep.created_at).toLocaleString("pt-BR");

        let msg = `🚀 *Status do Deployment*\n\n`;
        msg += `🌍 *Ambiente:* ${env}\n`;
        msg += `📊 *Status:* ${status.toUpperCase()}\n`;
        msg += `📅 *Último Update:* ${date}\n\n`;

        if (status === "success" && dep.payload?.web_url) {
            msg += `🔗 [Ver Site ao Vivo](${dep.payload.web_url})`;
        } else if (session.previewUrl) {
            msg += `🔗 [Ver Preview Principal](${session.previewUrl})`;
        }

        ctx.reply(msg, { parse_mode: "Markdown" });
    } catch (e) { ctx.reply(`❌ Erro ao consultar deploy: ${e.message}`); }
});

async function processUserPrompt(ctx, input, imageUrl = null) {
    if (!checkVip(ctx.chat.id)) {
        return ctx.reply("❌ *Acesso Restrito*\n\nVocê precisa de uma assinatura ativa para usar o bot. Use /plano para assinar e liberar seu acesso instantaneamente.", { parse_mode: "Markdown" });
    }
    const session = getSession(ctx.chat.id);
    if (!session.repo) return ctx.reply("❌ Selecione um projeto primeiro.");

    ctx.reply("🤔 Analisando e traçando estratégia...");
    try {
        const res = await handleAiAction({
            repoInput: session.repo,
            branch: "main",
            prompt: input,
            ghToken: session.githubToken,
            action: "STRATEGY",
            imageUrl
        });

        session.pendingPrompt = input;
        session.pendingImage = imageUrl;
        session.pendingStrategy = res;

        const msg = `🎯 *Estratégia Planejada:*\n\n${res.strategy}\n\n*Arquivos afetados:* ${res.filesToChange.join(", ")}\n\n*Posso prosseguir com a codificação?*`;
        ctx.replyWithMarkdown(msg, Markup.inlineKeyboard([
            [Markup.button.callback("✅ Sim, pode codar", "confirm_code")],
            [Markup.button.callback("❌ Não, cancelar", "cancel_code")]
        ]));
    } catch (e) { ctx.reply(formatError(e), { parse_mode: "Markdown" }); }
}

bot.on("photo", async (ctx) => {
    const photo = ctx.message.photo[ctx.message.photo.length - 1];
    const link = await ctx.telegram.getFileLink(photo.file_id);
    const caption = ctx.message.caption || "Analise esta imagem e aplique no projeto.";
    await processUserPrompt(ctx, caption, link.href);
});

// Helper para formatar erros
function formatError(e) {
    if (e.message.includes("429") || e.message.includes("quota")) {
        return `⚠️ *Limite de Uso Atingido (Quota Excedida)*\n\nO servidor de IA atingiu o limite de requisições temporariamente. Por favor, aguarde alguns minutos e tente novamente.`;
    }
    return `❌ Erro: ${e.message}`;
}

bot.action("confirm_code", async (ctx) => {
    const session = getSession(ctx.chat.id);
    if (!session.pendingPrompt) return ctx.answerCbQuery("Nada pendente.");

    ctx.editMessageText("⚙️ Gerando código... isso pode levar um momento.");
    try {
        const proposal = await handleAiAction({
            repoInput: session.repo,
            branch: "main",
            prompt: session.pendingPrompt,
            ghToken: session.githubToken,
            action: "PROPOSE",
            imageUrl: session.pendingImage
        });

        session.lastProposal = proposal;
        session.pendingPrompt = null;

        if (!proposal || !proposal.commitMessage) {
            throw new Error("A IA não gerou uma mensagem de commit válida.");
        }

        const msg = `📝 *Código Gerado!*\n\n*Mensagem:* ${proposal.commitMessage}\n\n*Notas:* ${proposal.notes || "N/A"}`;
        ctx.replyWithMarkdown(msg, Markup.inlineKeyboard([
            [Markup.button.callback("🚀 Aplicar Mudança", "apply_commit")],
            [Markup.button.callback("❌ Descartar", "cancel_code")]
        ]));
    } catch (e) { ctx.reply(formatError(e), { parse_mode: "Markdown" }); }
});

bot.action("cancel_code", (ctx) => {
    const session = getSession(ctx.chat.id);
    session.pendingPrompt = null;
    session.pendingImage = null;
    ctx.editMessageText("❌ Operação cancelada.");
});

bot.on("text", async (ctx) => {
    if (ctx.message.text.startsWith("/")) return;
    const session = getSession(ctx.chat.id);
    const input = ctx.message.text.trim();

    if (session.stage === "WAITING_FOR_TOKEN") {
        try {
            await ghFetchJson("https://api.github.com/user", { token: input });
            session.githubToken = input;
            session.stage = "WAITING_FOR_REPO";
            saveSessions();
            ctx.reply("✅ Token OK! Envie o repo ou use /meus_projetos");
        } catch { ctx.reply("❌ Token inválido."); }
    } else if (session.stage === "WAITING_FOR_REPO") {
        try {
            const { owner, repo } = parseRepo(input);
            await ghFetchJson(`https://api.github.com/repos/${owner}/${repo}`, { token: session.githubToken });
            session.repo = `${owner}/${repo}`;
            session.stage = "READY";
            saveSessions();
            ctx.reply("✅ Tudo pronto! O que vamos codar?");
        } catch { ctx.reply("❌ Repositório inacessível."); }
    } else if (session.stage === "WAITING_FOR_PROMPT_IDEA") {
        ctx.reply("🪄 Elaborando seu prompt mestre...");
        try {
            const client = new OpenAI({ apiKey: OPENAI_API_KEY });
            const promptIdea = ctx.message.text.trim();

            const systemPrompt = `Você é um especialista em engenharia de prompt para Lovable.dev.
Seu objetivo é transformar uma ideia simples em um prompt detalhado e técnico que o Lovable entenda perfeitamente.
Use diretrizes de: Shadcn/UI, Lucide Icons, Tailwind CSS e Supabase.
O prompt gerado deve ser em PORTUGUÊS e focado em ser copiado e colado diretamente no Lovable.`;

            const resp = await client.chat.completions.create({
                model: DEFAULT_MODEL,
                messages: [
                    { role: "system", content: systemPrompt },
                    { role: "user", content: `Crie um prompt mestre para o Lovable baseado nesta ideia: "${promptIdea}". O prompt deve pedir um design premium, responsivo e funcional.` }
                ]
            });

            const generatedPrompt = resp.choices[0].message.content;
            session.stage = "READY";
            saveSessions();

            ctx.reply(`✅ *Aqui está seu Prompt Mestre!*\n\nCopie o texto abaixo e cole no Lovable.dev:\n\n\`\`\`\n${generatedPrompt}\n\`\`\``, { parse_mode: "Markdown" });
        } catch (e) {
            ctx.reply(formatError(e), { parse_mode: "Markdown" });
        }
    } else if (session.stage === "WAITING_FOR_LANG") {
        const lang = input.trim();
        session.stage = "READY";
        ctx.reply(`🌍 Traduzindo site para ${lang}... Isso pode demorar vários minutos.`);
        try {
            const res = await handleAiAction({
                repoInput: session.repo,
                branch: "main",
                prompt: `Traduza todo o site (textos nos componentes TSX e index.html) para o idioma: ${lang}. Mantenha a estrutura do código intacta.`,
                ghToken: session.githubToken,
                action: "PROPOSE"
            });
            session.lastProposal = res;
            ctx.reply(`✅ Tradução Completa!\n\nNota: ${res.notes}\n\nPosso aplicar as mudanças?`, {
                parse_mode: "Markdown",
                ...Markup.inlineKeyboard([[Markup.button.callback("🚀 Aplicar Tradução", "apply_commit")]])
            });
        } catch (e) { ctx.reply(`❌ Erro: ${e.message}`); }
    } else if (session.stage === "WAITING_FOR_REFINE") {
        const feedback = input.trim();
        const lastProp = session.lastAppliedProposal;
        session.stage = "READY";

        ctx.reply("⚙️ Refinando código com base no seu feedback...");
        try {
            const fullPrompt = `O usuário não gostou da última alteração. 
            CONTEXTO DA ÚLTIMA TENTATIVA: 
            Mensagem: ${lastProp.commitMessage}
            Notas: ${lastProp.notes}
            
            FEEDBACK DO USUÁRIO: "${feedback}"
            
            Com base nisso, refaça a alteração corrigindo o que foi pedido.`;

            const proposal = await handleAiAction({
                repoInput: session.repo,
                branch: "main",
                prompt: fullPrompt,
                ghToken: session.githubToken,
                action: "PROPOSE"
            });

            session.lastProposal = proposal;

            if (!proposal || !proposal.commitMessage) {
                throw new Error("Falha ao refinar: A IA não gerou código válido.");
            }

            const msg = `📝 *Refinamento Concluído!*\n\n*Nova Mensagem:* ${proposal.commitMessage}\n\n*Notas do Ajuste:* ${proposal.notes}`;
            ctx.replyWithMarkdown(msg, Markup.inlineKeyboard([
                [Markup.button.callback("🚀 Aplicar Ajuste", "apply_commit")],
                [Markup.button.callback("❌ Descartar", "cancel_code")]
            ]));
        } catch (e) { ctx.reply(formatError(e), { parse_mode: "Markdown" }); }
    } else if (session.stage === "ADMIN_WAITING_FOR_PRICE") {
        const newPrice = parseFloat(input.replace(',', '.'));
        if (isNaN(newPrice)) return ctx.reply("❌ Valor inválido. Use pontos ou vírgulas (Ex: 19.90)");
        const config = getSystemConfig();
        config.planPrice = newPrice;
        saveSessions();
        session.stage = "READY";
        ctx.reply(`✅ Novo preço do plano definido para: R$ ${newPrice.toFixed(2).replace('.', ',')}`);
    } else if (session.stage === "ADMIN_WAITING_FOR_REF_DAYS") {
        const newDays = parseInt(input);
        if (isNaN(newDays)) return ctx.reply("❌ Quantidade de dias inválida.");
        const config = getSystemConfig();
        config.referralDays = newDays;
        saveSessions();
        session.stage = "READY";
        ctx.reply(`✅ Novo bônus de indicação definido para: ${newDays} dias`);
    } else if (session.stage === "ADMIN_WAITING_FOR_VIP_ID") {
        const targetId = input.trim();
        const targetSession = getSession(targetId);
        targetSession.isVip = true;
        const expiry = new Date();
        expiry.setDate(expiry.getDate() + 30);
        targetSession.subscriptionExpiry = expiry.toISOString();
        saveSessions();
        session.stage = "READY";
        ctx.reply(`✅ Usuário ${targetId} agora é VIP até ${targetSession.subscriptionExpiry}`);
        bot.telegram.sendMessage(targetId, "🎉 *VOCÊ GANHOU ACESSO VIP!*\n\nUm administrador liberou seu acesso mensal. Aproveite todos os recursos!", { parse_mode: "Markdown" }).catch(() => { });
    } else if (session.stage === "ADMIN_WAITING_FOR_BROADCAST") {
        const broadcastMsg = input;
        session.stage = "READY";
        ctx.reply("⏳ Enviando mensagem para todos... isso pode demorar.");
        let success = 0;
        let fail = 0;
        for (const [chatId] of sessions) {
            bot.telegram.sendMessage(chatId, `📢 *AVISO IMPORTANTE*\n\n${broadcastMsg}`, { parse_mode: "Markdown" })
                .then(() => success++)
                .catch(() => fail++);
        }
        setTimeout(() => ctx.reply(`📢 Transmissão concluída!\n✅ Sucesso: ${success}\n❌ Falha: ${fail}`), 3000);
    } else if (session.stage === "READY") {
        const isQuestion = input.endsWith("?");
        if (isQuestion) {
            ctx.reply("🤔 Analisando para explicar...");
            try {
                // Para explicação, usamos o handleAiAction diretamente com as instruções de WebCoding
                const res = await handleAiAction({
                    repoInput: session.repo,
                    branch: "main",
                    prompt: input,
                    ghToken: session.githubToken,
                    action: "STRATEGY"
                });
                return ctx.reply(`📖 *Explicação:*\n\n${res.strategy}`, { parse_mode: "Markdown" });
            } catch (e) { ctx.reply(formatError(e), { parse_mode: "Markdown" }); }
        } else {
            await processUserPrompt(ctx, input);
        }
    }
});

const myCommands = [
    { command: "start", description: "🚀 Iniciar" },
    { command: "audit", description: "🛡️ Auditoria (Novo)" },
    { command: "refine", description: "🔄 Refinar Código" },
    { command: "plano", description: "💎 Assinatura VIP" },
    { command: "validade", description: "📅 Minha Validade" },
    { command: "meus_projetos", description: "📁 Meus Projetos" },
    { command: "token", description: "🔑 Token GitHub" },
    { command: "help", description: "❓ Ajuda" }
];

async function runAuditOld(session) {
    if (!session.repo || !session.githubToken) throw new Error("Configure o repositório (`/start`) e o token (`/token`) primeiro.");

    const { owner, repo } = parseRepo(session.repo);
    const report = [];
    report.push(`🔍 *RELATÓRIO DE AUDITORIA* para ${owner}/${repo}\n`);

    // 1. Dependency Check
    try {
        const pkgData = await ghFetchJson(`https://api.github.com/repos/${owner}/${repo}/contents/package.json`, { token: session.githubToken });
        const pkgContent = Buffer.from(pkgData.data.content, 'base64').toString('utf-8');
        const pkg = JSON.parse(pkgContent);
        const deps = { ...pkg.dependencies, ...pkg.devDependencies };

        const criticalLibs = ["framer-motion", "clsx", "tailwind-merge", "lucide-react", "@radix-ui/react-slot"];
        const missing = criticalLibs.filter(lib => !deps[lib]);

        if (missing.length > 0) {
            report.push(`🚨 *DEPENDÊNCIAS AUSENTES (Risco de Quebra):*`);
            missing.forEach(lib => report.push(`❌ ${lib} (Instale agora!)`));
        } else {
            report.push(`✅ Dependências Críticas: OK`);
        }
    } catch (e) {
        report.push(`⚠️ Não foi possível ler package.json: ${e.message}`);
    }

    report.push("");

    // 2. Security Check (RLS)
    try {
        const treeUrl = `https://api.github.com/repos/${owner}/${repo}/git/trees/main?recursive=1`;
        const treeData = await gitHubFetch(treeUrl, { token: session.githubToken });
        const migrations = treeData.data.tree.filter(f => f.path.startsWith("supabase/migrations/") && f.path.endsWith(".sql"));

        if (migrations.length === 0) {
            report.push(`ℹ️ Nenhuma migração Supabase encontrada.`);
        } else {
            let rlsIssues = 0;
            // Checar apenas os ultimos 3 arquivos para ser rapido
            const recent = migrations.slice(-3);

            for (const file of recent) {
                const fileData = await gitHubFetch(`https://api.github.com/repos/${owner}/${repo}/contents/${file.path}`, { token: session.githubToken });
                const content = Buffer.from(fileData.data.content, 'base64').toString('utf-8');

                // Se cria tabela mas nao ativa RLS
                if (content.includes("CREATE TABLE") && !content.includes("ENABLE ROW LEVEL SECURITY")) {
                    report.push(`⚠️ Potencial Falha de Segurança em: \`${file.path.split('/').pop()}\`\n(Tabela criada sem RLS explícito)`);
                    rlsIssues++;
                }
            }
            if (rlsIssues === 0) report.push(`✅ Verificação de Segurança (RLS): OK`);
        }
    } catch (e) {
        report.push(`⚠️ Erro ao verificar segurança: ${e.message}`);
    }

    return report.join("\n");
}

bot.command("audit", async (ctx) => {
    const session = getSession(ctx.chat.id);
    if (!checkVip(ctx.chat.id)) return ctx.reply("🔒 Recurso exclusivo para assinantes VIP.");

    ctx.reply("🕵️‍♂️ Iniciando auditoria completa... analisando repositório...");
    try {
        const analysis = await runAuditOld(session);
        ctx.replyWithMarkdown(analysis);
    } catch (e) {
        ctx.reply(`❌ Erro na auditoria: ${e.message}`);
    }
});

// Registro de comandos na Barra de Menu do Telegram
// Comandos centralizados acima


bot.telegram.setMyCommands(myCommands, { scope: { type: 'default' } });
bot.telegram.setMyCommands(myCommands, { scope: { type: 'all_private_chats' } })
    .then(() => log("Comandos registrados no menu do Telegram (Global e Privado)"));

bot.launch().then(() => log("Bot Ativo"));
app.listen(PORT, () => log(`Servidor na porta ${PORT}`));