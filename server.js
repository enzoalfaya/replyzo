// =============================================================================
//  Servidor — respostas automaticas a comentarios (o "ManyChat" caseiro).
// -----------------------------------------------------------------------------
//  - Recebe webhooks da Meta (Instagram + Facebook) em /webhooks/meta.
//  - Faz match de palavras-chave e responde: FB = comentario publico;
//    IG = comentario publico + DM (private reply).
//  - Dashboard em /dashboard (senha via DASHBOARD_PASS).
// =============================================================================

import "dotenv/config";
import express from "express";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  listRules,
  getRule,
  createRule,
  updateRule,
  deleteRule,
  listAutomationEvents,
  automationStats,
  statsPorConta,
  recordLinkClick,
  recordFunnelStep,
  getEventByToken,
  resetClicks,
  markConversion,
  backfillEventStrategies,
  listAccounts,
  getAccount,
  upsertAccount,
  deleteAccount,
  accountCounts,
  migrarContaDoEnv,
} from "./lib/db.js";
import {
  metaVerifyChallenge,
  verifyMetaSignature,
  processMetaWebhook,
  igConfigured,
  fbConfigured,
  igSubscribeApp,
  refreshIgToken,
  pollInstagramComments,
  listMedia,
  backfillComments,
  diagnostics,
  usoMeta,
  contaDoEnv,
  completarConta,
  igAuthUrl,
  igTrocarCodigo,
  renovarTokensIg,
} from "./lib/social.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 4300;

// -----------------------------------------------------------------------------
//  Senha do dashboard. Define DASHBOARD_PASS no .env. Se nao definires, geramos
//  uma aleatoria no arranque e mostramo-la aqui no terminal (visivel so a ti).
// -----------------------------------------------------------------------------
const DASHBOARD_PASS =
  process.env.DASHBOARD_PASS || crypto.randomBytes(6).toString("hex");
const DASHBOARD_PASS_GENERATED = !process.env.DASHBOARD_PASS;

// -----------------------------------------------------------------------------
//  Webhook da Meta (Instagram + Facebook).
//  GET  -> handshake de verificacao (devolve hub.challenge).
//  POST -> recebe eventos de comentario. Precisa do corpo CRU para validar a
//          assinatura, por isso fica aqui, antes do express.json().
// -----------------------------------------------------------------------------
app.get("/webhooks/meta", (req, res) => {
  const challenge = metaVerifyChallenge(req.query);
  if (challenge) return res.status(200).send(challenge);
  console.warn("[meta] verificacao falhou (verify_token nao bate).");
  return res.sendStatus(403);
});

// Registo em memoria dos ultimos webhooks recebidos. Serve para diagnosticar
// "a Meta esta mesmo a entregar isto?" — visivel em GET /api/webhooks/recent.
const RECENT_HOOKS = [];
// Contadores CUMULATIVOS (nunca apagados) — o buffer de 80 é enchido pelo FB e
// podia esconder um webhook IG por evicção. Isto conta a verdade desde o arranque.
const HOOK_TOTALS = { since: new Date().toISOString(), byObject: {}, lastIgAt: null };
function noteHook(info) {
  RECENT_HOOKS.unshift({ at: new Date().toISOString(), ...info });
  if (RECENT_HOOKS.length > 80) RECENT_HOOKS.length = 80;
  const obj = info.object || "desconhecido";
  HOOK_TOTALS.byObject[obj] = (HOOK_TOTALS.byObject[obj] || 0) + 1;
  if (obj === "instagram") HOOK_TOTALS.lastIgAt = new Date().toISOString();
}

app.post("/webhooks/meta", express.raw({ type: "application/json" }), (req, res) => {
  const sigOk = verifyMetaSignature(req.body, req.get("x-hub-signature-256"));
  let peek = null;
  try {
    peek = JSON.parse(req.body.toString("utf8"));
  } catch {
    /* corpo nao-JSON: fica registado na mesma, abaixo */
  }
  noteHook({
    sigOk,
    sig: req.get("x-hub-signature-256") || null,
    object: peek?.object || null,
    fields: (peek?.entry || []).flatMap((e) => (e.changes || []).map((c) => c.field)),
    raw: req.body.toString("utf8").slice(0, 4000),
  });

  if (!sigOk) {
    console.warn("[meta] assinatura invalida — evento ignorado.");
    return res.sendStatus(401);
  }
  const body = peek;
  if (!body) return res.sendStatus(400);
  // Responde JA (200) para a Meta nao repetir; processa a seguir sem bloquear.
  res.sendStatus(200);
  processMetaWebhook(body).catch((err) =>
    console.error("[meta] processMetaWebhook:", err.message)
  );
});

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// Health check (usado pelo Render).
app.get("/health", (_req, res) => res.json({ ok: true }));

// Link rastreado enviado nas respostas/DMs: regista a abertura e redireciona
// para o destino (que ja leva o utm_source para a atribuicao no checkout).
// BOTS (a Meta abre todos os links para gerar a pre-visualizacao!) recebem o
// redirect na mesma, mas NAO contam como clique — senao todo o link aparecia
// "aberto" segundos depois de enviado.
const BOT_UA_RE =
  /bot|crawl|spider|preview|scan|fetch|facebookexternalhit|facebot|meta-externalagent|whatsapp|telegram|skype|slack|discord|curl|wget|python|axios|headless/i;
const isBot = (ua) => !ua || BOT_UA_RE.test(ua);

app.get("/r/:token", (req, res) => {
  const ua = String(req.get("user-agent") || "");
  const ev = isBot(ua) ? getEventByToken(req.params.token) : recordLinkClick(req.params.token);
  if (!ev || !ev.link_url) return res.status(404).send("Este link já não está disponível.");
  res.redirect(302, ev.link_url);
});

// Beacon do funil: /px.js (no teu site) chama isto quando alguém clica em
// "ver as 500 receitas" (step=cta) ou chega à página de vendas (step=sales).
// Responde sempre com um GIF 1x1 transparente. Ignora bots (não executam JS,
// mas filtramos na mesma por segurança).
const PIXEL_GIF = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
// GET (Image) e POST (navigator.sendBeacon) — os dados vão nos query params.
app.all("/t", (req, res) => {
  if (!isBot(String(req.get("user-agent") || ""))) {
    const token = String(req.query.token || "").replace(/^rzo_/, "").trim();
    const step = String(req.query.step || "");
    if (token && (step === "cta" || step === "sales")) recordFunnelStep(token, step);
  }
  res.set("Content-Type", "image/gif");
  res.set("Cache-Control", "no-store");
  res.end(PIXEL_GIF);
});

// Limpa TODAS as contagens de cliques (para zerar falsos positivos antigos).
app.post("/api/clicks/reset", requireDash, (_req, res) => {
  res.json({ ok: resetClicks() });
});

// -----------------------------------------------------------------------------
//  Autenticacao do dashboard (cabecalho x-dash-key, comparacao em tempo
//  constante para nao dar pistas por timing).
// -----------------------------------------------------------------------------
function requireDash(req, res, next) {
  const provided = String(req.get("x-dash-key") || "");
  const expected = DASHBOARD_PASS;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
  if (!ok) return res.status(401).json({ error: "Nao autorizado." });
  next();
}

// -----------------------------------------------------------------------------
//  API de gestao das regras (todas exigem a senha do dashboard).
// -----------------------------------------------------------------------------


// -----------------------------------------------------------------------------
//  Resolve a conta de um pedido: usa ?account=N (ou o campo account_id do
//  corpo) e, se nao vier nada, a primeira conta ativa.
// -----------------------------------------------------------------------------
function contaDoPedido(req) {
  const id = Number(req.query.account || req.body?.account_id) || 0;
  if (id) return getAccount(id);
  return listAccounts({ activeOnly: true })[0] || null;
}

// Estado + lista de regras + últimos eventos + contagens (KPIs).
app.get("/api/automation", requireDash, (req, res) => {
  // `account` = conta escolhida no painel (0/vazio = todas juntas).
  const accountId = Number(req.query.account) || 0;
  const contas = listAccounts();
  // As removidas vao tambem, so para o painel conseguir pôr nome no historico
  // que elas deixaram (vendas, atividade). Nao entram no seletor.
  const todas = listAccounts({ incluirRemovidas: true });
  const acc = accountId ? getAccount(accountId) : null;
  res.json({
    accounts: todas.map((c) => ({
      id: c.id,
      nome: c.nome,
      page_id: c.page_id,
      ig_username: c.ig_username,
      active: c.active,
      removed: c.removed ? 1 : 0,
      ...accountCounts(c.id),
    })),
    accountId,
    igConfigured: igConfigured(acc || contas[0]),
    fbConfigured: fbConfigured(acc || contas[0]),
    rules: listRules({ accountId }),
    events: listAutomationEvents({ limit: 100, accountId }),
    stats: automationStats({ since: Number(req.query.since) || 0, accountId }),
    // Numeros de cada perfil — so precisos quando se esta a ver tudo junto.
    porConta: accountId ? null : statsPorConta({ since: Number(req.query.since) || 0 }),
  });
});

// Criar OU atualizar uma regra. Sem `id` -> cria; com `id` -> atualiza.
app.post("/api/automation/rules", requireDash, (req, res) => {
  const b = req.body || {};
  const platform = b.platform === "fb" ? "fb" : b.platform === "ig" ? "ig" : null;
  if (!b.id && (!platform || !String(b.keyword || "").trim())) {
    return res.status(400).json({ ok: false, error: "Faltam 'platform' (ig|fb) e 'keyword'." });
  }
  // O Facebook TAMBEM manda DM agora (Messenger) — e alias a unica forma de o
  // link ficar clicavel em comentarios de anuncios.
  const dm_text = b.dm_text || "";
  if (b.id) {
    const ok = updateRule(b.id, {
      ...(b.platform ? { platform } : {}),
      ...(b.keyword != null ? { keyword: b.keyword } : {}),
      ...(b.match_type != null ? { match_type: b.match_type } : {}),
      ...(b.reply_public != null ? { reply_public: b.reply_public } : {}),
      ...(b.dm_text != null ? { dm_text } : {}),
      ...(b.active != null ? { active: b.active } : {}),
      ...(b.strategy != null ? { strategy: b.strategy } : {}),
      ...(b.step_label != null ? { step_label: b.step_label } : {}),
      ...(b.media_id != null ? { media_id: b.media_id } : {}),
      ...(b.replies_json != null ? { replies_json: b.replies_json } : {}),
      ...(b.once_per_user != null ? { once_per_user: b.once_per_user } : {}),
      ...(b.dm_kind != null ? { dm_kind: b.dm_kind === "button" ? "button" : "text" } : {}),
      ...(b.dm_btn_label != null ? { dm_btn_label: b.dm_btn_label } : {}),
      ...(b.dm_btn_url != null ? { dm_btn_url: b.dm_btn_url } : {}),
      ...(b.require_follow != null ? { require_follow: b.require_follow ? 1 : 0 } : {}),
      ...(b.dm_sem_seguir != null ? { dm_sem_seguir: b.dm_sem_seguir } : {}),
      ...(b.account_id != null ? { account_id: Number(b.account_id) || 0 } : {}),
    });
    // Etiquetar uma regra reclassifica logo os eventos antigos que ela gerou.
    backfillEventStrategies();
    return res.json({ ok, rule: getRule(b.id) });
  }
  // A que perfil pertence a regra. Com varios perfis ligados NAO adivinhamos:
  // uma regra no perfil errado responde pela conta errada, e isso so se
  // descobre depois de sair para o publico.
  const ligadas = listAccounts({ activeOnly: true });
  const contaDaRegra = Number(b.account_id) || (ligadas.length === 1 ? ligadas[0].id : 0);
  if (!contaDaRegra) {
    return res.status(400).json({
      ok: false,
      error: ligadas.length
        ? "Escolhe o perfil a que esta automação pertence."
        : "Liga um perfil antes de criar automações.",
    });
  }

  const id = createRule({
    platform,
    keyword: b.keyword,
    match_type: b.match_type || "contains",
    reply_public: b.reply_public || "",
    dm_text,
    active: b.active != null ? b.active : 1,
    strategy: b.strategy || "",
    step_label: b.step_label || "",
    media_id: b.media_id || "",
    replies_json: b.replies_json || "",
    once_per_user: b.once_per_user || 0,
    dm_kind: b.dm_kind === "button" ? "button" : "text",
    dm_btn_label: b.dm_btn_label || "",
    dm_btn_url: b.dm_btn_url || "",
    account_id: contaDaRegra,
    require_follow: b.require_follow ? 1 : 0,
    dm_sem_seguir: b.dm_sem_seguir || "",
  });
  if (!id) return res.status(500).json({ ok: false, error: "Não foi possível criar a regra." });
  backfillEventStrategies();
  res.json({ ok: true, rule: getRule(id) });
});

// Diagnóstico da saúde dos tokens (IG/FB ainda válidos junto da Meta?).
app.get("/api/diag", requireDash, async (req, res) => {
  // Junta o consumo REAL dos limites da Meta (percentagem 0-100), para se ver
  // com dados se ha margem para responder mais depressa.
  const acc = contaDoPedido(req);
  if (!acc) return res.status(400).json({ error: "Sem contas ligadas." });
  res.json({ ...(await diagnostics(acc)), conta: acc.nome || acc.page_id, uso: usoMeta() });
});

// Últimos webhooks que a Meta nos entregou (memória, desde o último arranque).
// Responde à pergunta "a Meta está mesmo a mandar os comentários do Instagram?".
app.get("/api/webhooks/recent", requireDash, (_req, res) => {
  const counts = {};
  for (const h of RECENT_HOOKS) {
    const k = `${h.object || "?"}:${h.fields?.join(",") || "?"}`;
    counts[k] = (counts[k] || 0) + 1;
  }
  res.json({ totals: HOOK_TOTALS, total: RECENT_HOOKS.length, counts, hooks: RECENT_HOOKS });
});

// Duplicar uma regra. A copia nasce DESLIGADA, para poderes mexer no que
// quiseres antes de a por a responder.
app.post("/api/automation/rules/:id/duplicate", requireDash, (req, res) => {
  const orig = getRule(req.params.id);
  if (!orig) return res.status(404).json({ ok: false, error: "Automação não encontrada." });
  const id = createRule({ ...orig, active: 0 });
  if (!id) return res.status(500).json({ ok: false, error: "Não foi possível duplicar." });
  res.json({ ok: true, rule: getRule(id) });
});

// Apagar uma regra.
app.delete("/api/automation/rules/:id", requireDash, (req, res) => {
  const ok = deleteRule(req.params.id);
  res.json({ ok });
});

// (Re)subscreve a conta de Instagram aos webhooks de comentarios. Idempotente;
// util depois de trocar o token do Instagram.
app.post("/api/ig/subscribe", requireDash, async (_req, res) => {
  const r = await igSubscribeApp();
  res.status(r.ok ? 200 : 400).json(r);
});

// Forca uma sondagem imediata dos comentarios do Instagram (para testar sem
// esperar pelo intervalo). Devolve quantos comentarios viu e quantos tratou.
app.post("/api/ig/poll", requireDash, async (req, res) => {
  const acc = contaDoPedido(req);
  if (!acc) return res.status(400).json({ ok: false, error: "Sem contas ligadas." });
  const r = await pollInstagramComments(acc);
  res.status(r.ok ? 200 : 400).json(r);
});

// Recuperar comentarios antigos de uma publicacao (os que ficaram por
// responder antes de a automacao existir). Por defeito SIMULA — so envia com
// dry_run=false, para nunca disparar um envio em massa por engano.
app.post("/api/backfill", requireDash, async (req, res) => {
  const b = req.body || {};
  const platform = b.platform === "ig" ? "ig" : "fb";
  const acc = contaDoPedido(req);
  if (!acc) return res.status(400).json({ ok: false, error: "Sem contas ligadas." });
  const r = await backfillComments(acc, platform, String(b.media_id || ""), {
    limit: Math.min(200, Math.max(1, Number(b.limit) || 30)),
    dryRun: b.dry_run !== false,
  });
  res.status(r.ok ? 200 : 400).json(r);
});


// -----------------------------------------------------------------------------
//  Contas ligadas (varios perfis no mesmo painel).
// -----------------------------------------------------------------------------
app.get("/api/accounts", requireDash, (_req, res) => {
  // O token nunca sai daqui: o painel so precisa de saber se existe. Um token
  // de Pagina nao expira, logo nao ha razao para o por num ecra ou num log.
  const accounts = listAccounts().map(({ page_token, ...resto }) => ({
    ...resto,
    tem_token: Boolean(page_token),
  }));
  res.json({ ok: true, accounts });
});

// Adiciona (ou atualiza) uma conta a partir de um token de Pagina. Confirmamos
// o token na Meta antes de gravar — assim nao fica uma conta que nao funciona.
app.post("/api/accounts", requireDash, async (req, res) => {
  const b = req.body || {};
  const token = String(b.page_token || "").trim();
  if (!token) return res.status(400).json({ ok: false, error: "Falta o token." });
  const G = "https://graph.facebook.com/v21.0";
  const pedir = async (url) => {
    const r = await fetch(url);
    return r.json().catch(() => ({}));
  };

  try {
    // Aceitamos QUALQUER token: da Pagina, de utilizador ou de Usuario do
    // Sistema. Primeiro perguntamos que Paginas o token alcanca; se nao
    // alcancar nenhuma, e porque ja e o token de uma Pagina.
    const paginas = [];
    const lista = await pedir(
      `${G}/me/accounts?fields=id,name,access_token,instagram_business_account{id,username}&access_token=${encodeURIComponent(token)}`
    );
    if (Array.isArray(lista.data) && lista.data.length) {
      for (const p of lista.data) if (p.access_token) paginas.push(p);
    } else {
      const eu = await pedir(
        `${G}/me?fields=id,name,instagram_business_account{id,username}&access_token=${encodeURIComponent(token)}`
      );
      if (eu.error || !eu.id) {
        return res.status(400).json({ ok: false, error: eu.error?.message || "Token inválido." });
      }
      paginas.push({ ...eu, access_token: token });
    }

    // Se pedirem uma Pagina especifica, fica so essa.
    const soEsta = String(b.page_id || "").trim();
    const alvo = soEsta ? paginas.filter((p) => p.id === soEsta) : paginas;
    if (!alvo.length) {
      return res.status(400).json({ ok: false, error: "Este token não alcança nenhuma Página." });
    }

    const ligadas = [];
    for (const p of alvo) {
      const ig = p.instagram_business_account || {};
      const id = upsertAccount({
        nome: p.name || "",
        page_id: p.id,
        page_token: p.access_token,
        ig_user_id: ig.id || "",
        ig_username: ig.username || "",
      });
      // Subscreve logo a Pagina aos webhooks (feed) — assim o Facebook desta
      // conta comeca a funcionar sem mais nenhum passo manual.
      let webhook = "não subscrita";
      try {
        const sub = await fetch(`${G}/${p.id}/subscribed_apps`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ subscribed_fields: "feed", access_token: p.access_token }),
        });
        const sd = await sub.json().catch(() => ({}));
        webhook = sd.success ? "subscrita" : sd.error?.message || "falhou";
      } catch (e) {
        webhook = e.message;
      }
      if (id) ligadas.push({ ...getAccount(id), webhook });
    }
    res.json({ ok: ligadas.length > 0, accounts: ligadas });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Voltar a perguntar a Meta o que esta ligado a esta conta. Util depois de
// ligares o Instagram a Pagina: nao e preciso apagar e voltar a criar.
app.post("/api/accounts/:id/refresh", requireDash, async (req, res) => {
  const acc = getAccount(req.params.id);
  if (!acc) return res.status(404).json({ ok: false, error: "Conta não encontrada." });
  try {
    const r = await fetch(
      `https://graph.facebook.com/v21.0/${acc.page_id}?fields=name,instagram_business_account{id,username}&access_token=${encodeURIComponent(acc.page_token)}`
    );
    const d = await r.json().catch(() => ({}));
    if (d.error) return res.status(400).json({ ok: false, error: d.error.message });
    const ig = d.instagram_business_account || {};
    upsertAccount({
      ...acc,
      nome: d.name || acc.nome,
      ig_user_id: ig.id || "",
      ig_username: ig.username || "",
    });
    res.json({ ok: true, account: getAccount(acc.id) });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Remover um perfil. Por omissao corta a ligacao e guarda o historico (as
// vendas que ja aconteceram continuam a contar, com o nome do perfil).
// Com ?purge=1 apaga tambem as regras e os eventos — irreversivel.
// -----------------------------------------------------------------------------
//  Ligar um Instagram SEM Pagina do Facebook (Business Login for Instagram).
//  Precisa de INSTAGRAM_APP_ID e INSTAGRAM_APP_SECRET no ambiente — sao
//  DIFERENTES do id/segredo da app de Facebook, e tiram-se do painel da Meta
//  em Instagram > API setup with Instagram login > Business login settings.
// -----------------------------------------------------------------------------
const IG_APP_ID = process.env.INSTAGRAM_APP_ID || "";
const IG_APP_SECRET = process.env.INSTAGRAM_APP_SECRET || "";
const urlPublica = () =>
  (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`).replace(/\/+$/, "");
const IG_REDIRECT = () => `${urlPublica()}/connect/instagram/callback`;

// Estados pendentes do OAuth (anti-CSRF). Vivem pouco e so em memoria.
const ESTADOS_IG = new Map();
function novoEstado() {
  const st = crypto.randomBytes(16).toString("hex");
  ESTADOS_IG.set(st, Date.now());
  // Limpeza preguicosa: fora os que ja passaram de 15 minutos.
  for (const [k, t] of ESTADOS_IG) if (Date.now() - t > 15 * 60 * 1000) ESTADOS_IG.delete(k);
  return st;
}

// O painel pergunta se isto esta configurado (para mostrar ou nao o botao).
app.get("/api/instagram/status", requireDash, (_req, res) => {
  res.json({
    ok: true,
    configurado: Boolean(IG_APP_ID && IG_APP_SECRET),
    redirect_uri: IG_REDIRECT(),
  });
});

// Começa a autorizacao: devolve o link para onde a pessoa deve ir.
app.post("/api/instagram/connect", requireDash, (_req, res) => {
  if (!IG_APP_ID || !IG_APP_SECRET) {
    return res.status(400).json({
      ok: false,
      error: "Falta INSTAGRAM_APP_ID / INSTAGRAM_APP_SECRET no servidor.",
    });
  }
  const url = igAuthUrl({ appId: IG_APP_ID, redirectUri: IG_REDIRECT(), state: novoEstado() });
  res.json({ ok: true, url });
});

// Retorno do Instagram. Nao exige a senha do painel (quem volta e o browser
// da pessoa, vindo do Instagram), por isso a protecao e o `state`.
app.get("/connect/instagram/callback", async (req, res) => {
  const pagina = (titulo, corpo) =>
    `<!doctype html><meta charset="utf-8"><title>${titulo}</title>
     <body style="font-family:system-ui;max-width:34rem;margin:12vh auto;padding:0 1.5rem;line-height:1.6">
     <h2>${titulo}</h2>${corpo}
     <p><a href="/dashboard">Voltar ao painel</a></p></body>`;

  if (req.query.error) {
    return res
      .status(400)
      .send(pagina("Autorização cancelada", `<p>${String(req.query.error_description || req.query.error)}</p>`));
  }
  const st = String(req.query.state || "");
  if (!ESTADOS_IG.has(st)) {
    return res.status(400).send(pagina("Pedido inválido ou expirado", "<p>Tenta ligar o perfil outra vez.</p>"));
  }
  ESTADOS_IG.delete(st);

  const r = await igTrocarCodigo({
    appId: IG_APP_ID,
    appSecret: IG_APP_SECRET,
    redirectUri: IG_REDIRECT(),
    code: String(req.query.code || ""),
  });
  if (!r.ok) return res.status(400).send(pagina("Não deu para ligar", `<p>${r.error}</p>`));

  const id = upsertAccount({
    nome: r.username ? "@" + r.username : "Instagram",
    page_token: r.token,
    ig_user_id: r.igUserId,
    ig_username: r.username,
    kind: "ig",
    token_expires: r.expiresAt,
  });
  if (!id) return res.status(500).send(pagina("Não deu para guardar", "<p>Tenta outra vez.</p>"));
  console.log(`  [ig-login] perfil ligado: @${r.username} (${r.igUserId})`);
  res.send(
    pagina(
      "Instagram ligado ✅",
      `<p><b>@${r.username}</b> está ligado e já responde a comentários. Não foi precisa nenhuma Página do Facebook.</p>`
    )
  );
});

app.delete("/api/accounts/:id", requireDash, (req, res) => {
  const apagarHistorico = String(req.query.purge || "") === "1";
  const antes = accountCounts(req.params.id);
  const ok = deleteAccount(req.params.id, { apagarHistorico });
  res.json({ ok, apagarHistorico, removido: antes });
});

// Publicacoes recentes (com miniatura) para escolher a que a regra se aplica.
app.get("/api/media", requireDash, async (req, res) => {
  const platform = req.query.platform === "fb" ? "fb" : "ig";
  const acc = contaDoPedido(req);
  if (!acc) return res.status(400).json({ ok: false, error: "Sem contas ligadas." });
  const r = await listMedia(acc, platform, 24);
  res.status(r.ok ? 200 : 400).json(r);
});

// -----------------------------------------------------------------------------
//  Ping de conversao vindo do checkout: "o clique rzo_{token} comprou".
//  Autenticado com o segredo partilhado CONVERSION_SECRET (cabecalho
//  x-conversion-key). Idempotente — repeticoes nao duplicam a venda.
// -----------------------------------------------------------------------------
const CONVERSION_SECRET = process.env.CONVERSION_SECRET || "";

app.post("/api/conversion", (req, res) => {
  if (!CONVERSION_SECRET) return res.status(503).json({ ok: false, error: "CONVERSION_SECRET não definido." });
  const provided = Buffer.from(String(req.get("x-conversion-key") || ""));
  const expected = Buffer.from(CONVERSION_SECRET);
  const authOk = provided.length === expected.length && crypto.timingSafeEqual(provided, expected);
  if (!authOk) return res.status(401).json({ ok: false, error: "Não autorizado." });

  const token = String(req.body?.token || "").replace(/^rzo_/, "").trim();
  if (!token) return res.status(400).json({ ok: false, error: "Falta o token." });
  const ev = markConversion(token, req.body?.amount);
  if (!ev) return res.status(404).json({ ok: false, error: "Token desconhecido." });
  console.log(`[conversion] 💰 venda atribuída a @${ev.username || "?"} (${ev.platform}, ${ev.comment_id})`);
  res.json({ ok: true });
});

// -----------------------------------------------------------------------------
//  Paginas exigidas pela Meta para por a app em Live Mode.
// -----------------------------------------------------------------------------
const legalPage = (title, body) => `<!DOCTYPE html><html lang="pt-PT"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;max-width:680px;margin:0 auto;padding:40px 20px;line-height:1.65;color:#16182d}h1{font-size:24px}h2{font-size:17px;margin-top:26px}p{margin:10px 0}</style>
</head><body><h1>${title}</h1>${body}
<p style="margin-top:30px;color:#6b6e85;font-size:13px">Última atualização: julho de 2026.</p></body></html>`;

app.get("/privacy", (_req, res) => {
  res.send(legalPage("Política de Privacidade", `
<p>Esta aplicação («Replyzo») é uma ferramenta privada de gestão de comentários, utilizada exclusivamente pelo proprietário das contas de redes sociais a que está ligada.</p>
<h2>Dados tratados</h2>
<p>A aplicação recebe da Meta notificações de comentários públicos feitos nas publicações das contas ligadas (texto do comentário, nome de utilizador de quem comentou e identificadores técnicos). Estes dados são usados apenas para responder automaticamente ao comentário e/ou enviar uma mensagem direta a quem o escreveu.</p>
<h2>Conservação</h2>
<p>Guardamos apenas registos técnicos mínimos (identificador do comentário e resultado da resposta) para evitar respostas duplicadas. Não vendemos, partilhamos nem cedemos dados a terceiros.</p>
<h2>Contacto</h2>
<p>Para questões sobre privacidade ou para pedir a eliminação de dados, contacta o proprietário através da conta de Instagram ou Página de Facebook ligada a esta aplicação, ou consulta a página de <a href="/data-deletion">eliminação de dados</a>.</p>`));
});

app.get("/data-deletion", (_req, res) => {
  res.send(legalPage("Eliminação de Dados", `
<p>Esta aplicação guarda apenas registos técnicos mínimos sobre comentários públicos (identificador do comentário e resultado da resposta automática). Não guarda mensagens privadas nem dados de perfil.</p>
<h2>Como pedir a eliminação</h2>
<p>Envia uma mensagem direta à conta de Instagram ou Página de Facebook ligada a esta aplicação a pedir a eliminação dos teus registos, indicando o teu nome de utilizador. Os registos associados serão eliminados no prazo de 30 dias.</p>`));
});

// Dashboard (o HTML/JS sao publicos; os DADOS exigem a senha acima).
app.get(["/", "/dashboard"], (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "dashboard.html"));
});

app.listen(PORT, () => {
  console.log(`✔ ManyChat caseiro a correr em http://localhost:${PORT}`);
  console.log(`  Dashboard:  http://localhost:${PORT}/dashboard`);
  console.log(`  Webhook:    http://localhost:${PORT}/webhooks/meta`);
  if (DASHBOARD_PASS_GENERATED) {
    console.log(`  Senha do dashboard (gerada agora): ${DASHBOARD_PASS}`);
  } else {
    console.log("  Senha do dashboard: (definida no .env)");
  }

  // Reclassifica eventos antigos com a estratégia atual das regras.
  const n = backfillEventStrategies();
  if (n) console.log(`  [funil] ${n} eventos reclassificados por estratégia`);

  // -------------------------------------------------------------------------
  //  Contas. A conta do .env passa a ser a primeira linha da tabela `accounts`
  //  (e as regras/eventos antigos ficam ligados a ela). Dai em diante as
  //  contas gerem-se pelo painel.
  // -------------------------------------------------------------------------
  const env = contaDoEnv();
  if (env) migrarContaDoEnv(env);
  const contas = listAccounts({ activeOnly: true });
  for (const c of contas) completarConta(c).catch(() => {});
  console.log(`  [contas] ${contas.length} ligada(s): ${contas.map((c) => c.nome || c.page_id).join(", ") || "nenhuma"}`);

  // -------------------------------------------------------------------------
  //  Instagram por SONDAGEM. A Meta so entrega webhooks de comentarios do
  //  Instagram a apps com Advanced Access (App Review), por isso vamos nos
  //  buscar os comentarios de X em X segundos. O Facebook continua por webhook.
  //  Com varias contas, sondamos TODAS (uma de cada vez, para nao disparar
  //  tudo ao mesmo tempo).
  // -------------------------------------------------------------------------
  const cada = Math.max(20, Number(process.env.IG_POLL_SECONDS) || 60);
  // De quando a quando voltamos a perguntar a Meta se algum perfil ganhou um
  // Instagram. Sem isto, um perfil sem IG ficava saltado para sempre e nunca
  // percebia que o Instagram tinha voltado a ser ligado a Pagina.
  let tick = 0;
  const RECHECAR_IG_A_CADA = Math.max(1, Math.round(600 / cada)); // ~10 min

  const sondar = async () => {
    tick++;
    for (const acc of listAccounts({ activeOnly: true })) {
      if (!igConfigured(acc)) {
        if (acc.page_token && tick % RECHECAR_IG_A_CADA === 1) {
          await completarConta(acc).catch(() => {});
          if (igConfigured(acc)) {
            console.log(`  [ig] ${acc.nome || acc.page_id}: Instagram ligado — a retomar.`);
          }
        }
        if (!igConfigured(acc)) continue;
      }
      try {
        const r = await pollInstagramComments(acc);
        const quem = acc.nome || acc.page_id;
        if (!r.ok) console.warn(`  [ig-poll] ${quem}: falhou — ${r.error}`);
        else if (r.handled) console.log(`  [ig-poll] ${quem}: ${r.handled} comentario(s) tratados`);
      } catch (e) {
        console.error("  [ig-poll]", e.message);
      }
    }
  };
  // Renovacao dos tokens de 60 dias (perfis ligados pelo Instagram). Corre no
  // arranque e depois uma vez por dia; renova com 15 dias de antecedencia,
  // por isso ha muitas tentativas antes de um token chegar a morrer.
  const renovar = () =>
    renovarTokensIg().catch((e) => console.error("  [ig-token]", e.message));
  renovar();
  setInterval(renovar, 24 * 3600 * 1000);

  console.log(`  [ig] sondagem de comentarios a cada ${cada}s`);
  sondar();
  setInterval(sondar, cada * 1000);
});
