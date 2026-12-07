// =============================================================================
//  Base de dados (SQLite, ficheiro data/social.db).
// -----------------------------------------------------------------------------
//  Usa o modulo nativo do Node (node:sqlite) — sem dependencias externas.
//  automation_rules  -> regras palavra-chave -> resposta (por plataforma).
//  automation_events -> registo por COMENTARIO, com dedup: a chave primaria
//                       '{plataforma}:{comment_id}' garante que respondemos SO
//                       1x por comentario (a Meta tambem so deixa 1 DM por
//                       comentario, para sempre).
// =============================================================================

import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// DATA_DIR configuravel (ex.: disco persistente do Render em producao).
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "..", "data");
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, "social.db"));
db.exec("PRAGMA journal_mode = WAL;");
db.exec(`
  -- Contas ligadas (uma Pagina de Facebook + o Instagram associado).
  -- Varias contas = varios perfis a responder pelo mesmo painel.
  CREATE TABLE IF NOT EXISTS accounts (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    nome        TEXT,               -- como aparece no painel
    page_id     TEXT NOT NULL UNIQUE,
    page_token  TEXT NOT NULL,
    ig_user_id  TEXT DEFAULT '',    -- descoberto a partir da Pagina
    ig_username TEXT DEFAULT '',
    active      INTEGER DEFAULT 1,
    created     INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS automation_rules (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    platform     TEXT NOT NULL,             -- 'ig' | 'fb'
    keyword      TEXT NOT NULL,             -- palavra/expressão a detetar
    match_type   TEXT DEFAULT 'contains',   -- 'contains' | 'exact' | 'starts'
    reply_public TEXT,                       -- resposta pública ao comentário
    dm_text      TEXT,                       -- DM/private reply (só Instagram)
    active       INTEGER DEFAULT 1,
    created      INTEGER NOT NULL,
    updated      INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_rules_platform ON automation_rules(platform, active);

  CREATE TABLE IF NOT EXISTS automation_events (
    id         TEXT PRIMARY KEY,   -- '{platform}:{comment_id}' (dedup)
    platform   TEXT,
    comment_id TEXT,
    rule_id    INTEGER,
    did_public INTEGER DEFAULT 0,
    did_dm     INTEGER DEFAULT 0,
    ok         INTEGER DEFAULT 1,
    error      TEXT,
    created    INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_autoevents_created ON automation_events(created);
`);

// Migracoes: adiciona colunas a bases de dados antigas (ignora se ja existem).
// username    -> quem comentou (para mostrar no dashboard e saber quem clicou)
// link_token  -> token do link rastreado enviado na resposta/DM (/r/{token})
// link_url    -> destino original do link (para onde redirecionamos)
// clicks      -> quantas vezes o link foi aberto
// first_click -> epoch (segundos) da primeira abertura
// Contas ligadas pelo Instagram (sem Pagina) nao tem page_id. A tabela
// original exigia-o (NOT NULL), por isso recriamo-la uma vez a deixar o
// campo opcional. UNIQUE aceita varios NULL, logo varios perfis sem Pagina
// convivem sem colidir. Guardado: so corre se a coluna ainda for NOT NULL.
try {
  const cols = db.prepare("PRAGMA table_info(accounts)").all();
  const pageCol = cols.find((c) => c.name === "page_id");
  if (pageCol && pageCol.notnull) {
    const antes = db.prepare("SELECT COUNT(*) AS n FROM accounts").get().n;
    db.exec("BEGIN");
    db.exec(`
      CREATE TABLE accounts_novo (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        nome        TEXT,
        page_id     TEXT UNIQUE,              -- NULL quando nao ha Pagina
        page_token  TEXT NOT NULL,
        ig_user_id  TEXT DEFAULT '',
        ig_username TEXT DEFAULT '',
        active      INTEGER DEFAULT 1,
        created     INTEGER NOT NULL,
        removed     INTEGER DEFAULT 0
      );
    `);
    db.exec(`
      INSERT INTO accounts_novo (id, nome, page_id, page_token, ig_user_id, ig_username, active, created, removed)
      SELECT id, nome, page_id, page_token,
             COALESCE(ig_user_id,''), COALESCE(ig_username,''),
             COALESCE(active,1), created, ${cols.some((c) => c.name === "removed") ? "COALESCE(removed,0)" : "0"}
        FROM accounts;
    `);
    const depois = db.prepare("SELECT COUNT(*) AS n FROM accounts_novo").get().n;
    if (depois !== antes) throw new Error(`migracao perdeu linhas: ${antes} -> ${depois}`);
    db.exec("DROP TABLE accounts");
    db.exec("ALTER TABLE accounts_novo RENAME TO accounts");
    db.exec("COMMIT");
    console.log(`[db] accounts migrada para aceitar perfis sem Pagina (${depois} conta(s) intactas)`);
  }
} catch (err) {
  try { db.exec("ROLLBACK"); } catch { /* nao havia transacao */ }
  console.error("[db] migracao accounts falhou (segue com o esquema antigo):", err.message);
}

// Contas: `kind` = como o perfil esta ligado ('page' = Pagina do Facebook,
// 'ig' = Instagram Login, sem Pagina). `token_expires` so interessa ao 'ig',
// cujo token dura 60 dias e tem de ser renovado.
for (const col of ["kind TEXT DEFAULT 'page'", "token_expires INTEGER DEFAULT 0"]) {
  try {
    db.exec(`ALTER TABLE accounts ADD COLUMN ${col}`);
  } catch {
    /* coluna ja existe */
  }
}

// Contas: `removed` = perfil desligado pelo utilizador. Fica na tabela para o
// historico (vendas, atividade) continuar a ter nome, mas sai do seletor.
for (const col of ["removed INTEGER DEFAULT 0"]) {
  try {
    db.exec(`ALTER TABLE accounts ADD COLUMN ${col}`);
  } catch {
    /* coluna ja existe */
  }
}

for (const col of [
  "username TEXT",
  "link_token TEXT",
  "link_url TEXT",
  "clicks INTEGER DEFAULT 0",
  "first_click INTEGER",
  // Conversão (venda) atribuída a este clique, via ping do checkout:
  "purchased_at INTEGER",
  "purchase_amount INTEGER", // cêntimos
  // Etapas do funil na página da receita (via /px.js no site):
  "cta_clicks INTEGER DEFAULT 0",  // clicou "ver as 500 receitas"
  "sales_views INTEGER DEFAULT 0", // chegou à página de vendas
  // Estratégia/campanha (copiada da regra) — para separar funis (Receita/Quiz):
  "strategy TEXT",
  // Conta a que o evento pertence (multi-conta).
  "account_id INTEGER DEFAULT 0",
  // 1 = a pessoa pediu mas ainda nao seguia, recebeu o convite a seguir.
  "held_follow INTEGER DEFAULT 0",
]) {
  try {
    db.exec(`ALTER TABLE automation_events ADD COLUMN ${col}`);
  } catch {
    /* coluna ja existe */
  }
}
db.exec("CREATE INDEX IF NOT EXISTS idx_autoevents_token ON automation_events(link_token)");

// Definições chave/valor (ex.: token IG renovado, para sobreviver a reinícios).
db.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)");

/** Lê uma definição (ou null). */
export function getSetting(key) {
  try {
    const r = db.prepare("SELECT value FROM settings WHERE key = ?").get(key);
    return r ? r.value : null;
  } catch {
    return null;
  }
}
/** Grava uma definição. */
export function setSetting(key, value) {
  try {
    db.prepare("INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, String(value));
  } catch (err) {
    console.error("[db] setSetting:", err.message);
  }
}

// Regras: estratégia (etiqueta que agrupa o funil) e nome do passo intermédio
// (ex.: "Clicaram ver as 500 receitas" vs "Concluíram o quiz").
// media_id: publicacao a que a regra se aplica ('' = todas as publicacoes).
// replies_json: várias respostas públicas (JSON). O servidor escolhe uma ao
// acaso — variar o texto reduz muito o risco de a Meta marcar como spam.
// once_per_user: responder só uma vez a cada pessoa (por regra).
for (const col of [
  "strategy TEXT DEFAULT ''",
  "step_label TEXT DEFAULT ''",
  "media_id TEXT DEFAULT ''",
  "replies_json TEXT DEFAULT ''",
  "once_per_user INTEGER DEFAULT 0",
  // Formato da DM: 'text' (link no meio do texto) ou 'button' (botão clicável).
  "dm_kind TEXT DEFAULT 'text'",
  "dm_btn_label TEXT DEFAULT ''",
  "dm_btn_url TEXT DEFAULT ''",
  // Conta a que a regra pertence (multi-conta).
  "account_id INTEGER DEFAULT 0",
  // So entregar a quem SEGUE a conta (Instagram). `dm_sem_seguir` e o que
  // enviamos a quem ainda nao segue, em vez do material.
  "require_follow INTEGER DEFAULT 0",
  "dm_sem_seguir TEXT DEFAULT ''",
]) {
  try {
    db.exec(`ALTER TABLE automation_rules ADD COLUMN ${col}`);
  } catch {
    /* coluna ja existe */
  }
}

// ----- Contas -----------------------------------------------------------------

/** Contas ligadas (por omissao so as ativas). */
export function listAccounts({ activeOnly = false, incluirRemovidas = false } = {}) {
  try {
    const cond = [];
    if (activeOnly) cond.push("active = 1");
    if (!incluirRemovidas) cond.push("COALESCE(removed,0) = 0");
    const w = cond.length ? "WHERE " + cond.join(" AND ") : "";
    return db.prepare(`SELECT * FROM accounts ${w} ORDER BY id ASC`).all();
  } catch (err) {
    console.error("[db] listAccounts:", err.message);
    return [];
  }
}

/** Uma conta pelo id. */
export function getAccount(id) {
  try {
    return db.prepare("SELECT * FROM accounts WHERE id = ?").get(Number(id)) || null;
  } catch {
    return null;
  }
}

/** Encontra a conta pelo id da Pagina OU pelo id da conta de Instagram. */
export function findAccountByExternalId(externalId) {
  const ext = String(externalId || "");
  if (!ext) return null;
  try {
    return (
      db
        .prepare(
          "SELECT * FROM accounts WHERE (page_id = ? OR ig_user_id = ?) AND COALESCE(removed,0) = 0"
        )
        .get(ext, ext) || null
    );
  } catch {
    return null;
  }
}

/** Cria (ou atualiza, se a Pagina ja existir) uma conta. Devolve o id. */
export function upsertAccount({ nome = "", page_id = null, page_token, ig_user_id = "", ig_username = "", active = 1, kind = "page", token_expires = 0 } = {}) {
  // Perfil com Pagina identifica-se pela Pagina; perfil so de Instagram
  // identifica-se pela conta de Instagram.
  const comPagina = kind !== "ig" && page_id;
  const chave = comPagina ? String(page_id) : String(ig_user_id || "");
  if (!chave || !page_token) return null;
  try {
    const existente = comPagina
      ? db.prepare("SELECT id FROM accounts WHERE page_id = ?").get(chave)
      : db.prepare("SELECT id FROM accounts WHERE ig_user_id = ? AND kind = 'ig'").get(chave);
    if (existente) {
      db.prepare(
        `UPDATE accounts SET nome = ?, page_token = ?, ig_user_id = ?, ig_username = ?, active = ?,
                kind = ?, token_expires = ?, removed = 0
          WHERE id = ?`
      ).run(String(nome || ""), String(page_token), String(ig_user_id || ""), String(ig_username || ""), active ? 1 : 0, kind, Number(token_expires) || 0, existente.id);
      return existente.id;
    }
    const info = db
      .prepare(
        `INSERT INTO accounts(nome, page_id, page_token, ig_user_id, ig_username, active, kind, token_expires, created)
         VALUES(?,?,?,?,?,?,?,?,?)`
      )
      .run(String(nome || ""), comPagina ? String(page_id) : null, String(page_token), String(ig_user_id || ""), String(ig_username || ""), active ? 1 : 0, kind, Number(token_expires) || 0, Math.floor(Date.now() / 1000));
    return Number(info.lastInsertRowid);
  } catch (err) {
    console.error("[db] upsertAccount:", err.message);
    return null;
  }
}

/** Guarda os dados do Instagram descobertos a partir da Pagina. */
export function setAccountIg(id, { ig_user_id = "", ig_username = "" } = {}) {
  try {
    db.prepare("UPDATE accounts SET ig_user_id = ?, ig_username = ? WHERE id = ?")
      .run(String(ig_user_id || ""), String(ig_username || ""), Number(id));
  } catch (err) {
    console.error("[db] setAccountIg:", err.message);
  }
}

/** Guarda o token renovado de um perfil ligado pelo Instagram. */
export function setAccountToken(id, token, expiresAt) {
  try {
    db.prepare("UPDATE accounts SET page_token = ?, token_expires = ? WHERE id = ?")
      .run(String(token), Number(expiresAt) || 0, Number(id));
  } catch (err) {
    console.error("[db] setAccountToken:", err.message);
  }
}

/** Apaga uma conta (as regras e eventos dela ficam, marcados com o id antigo). */
/**
 * Remove um perfil. Por omissao e uma remocao SUAVE: corta a ligacao (apaga o
 * token, para nada mais ser enviado) e desliga as regras dele, mas guarda a
 * linha e o historico — assim as vendas e a atividade que ja aconteceram
 * continuam a ter nome em vez de virarem numeros orfaos.
 *
 * Com `apagarHistorico`, apaga tambem as regras e os eventos do perfil. Isso
 * destroi vendas registadas, por isso so acontece a pedido explicito.
 */
export function deleteAccount(id, { apagarHistorico = false } = {}) {
  const n = Number(id);
  if (!n) return false;
  try {
    if (apagarHistorico) {
      db.prepare("DELETE FROM automation_events WHERE account_id = ?").run(n);
      db.prepare("DELETE FROM automation_rules WHERE account_id = ?").run(n);
      return db.prepare("DELETE FROM accounts WHERE id = ?").run(n).changes > 0;
    }
    // Desliga as regras: sem token nao se responde, e assim ao religar o
    // perfil nada dispara sozinho antes de o reveres.
    db.prepare("UPDATE automation_rules SET active = 0 WHERE account_id = ?").run(n);
    return (
      db
        .prepare("UPDATE accounts SET removed = 1, active = 0, page_token = '' WHERE id = ?")
        .run(n).changes > 0
    );
  } catch (err) {
    console.error("[db] deleteAccount:", err.message);
    return false;
  }
}

/** Quantas regras e eventos um perfil tem (para avisar antes de remover). */
export function accountCounts(id) {
  const n = Number(id) || 0;
  try {
    const r = db.prepare("SELECT COUNT(*) AS n FROM automation_rules WHERE account_id = ?").get(n);
    const e = db
      .prepare(
        `SELECT COUNT(*) AS n, SUM(CASE WHEN purchased_at IS NOT NULL THEN 1 ELSE 0 END) AS vendas
           FROM automation_events WHERE account_id = ?`
      )
      .get(n);
    return { regras: r?.n || 0, eventos: e?.n || 0, vendas: e?.vendas || 0 };
  } catch {
    return { regras: 0, eventos: 0, vendas: 0 };
  }
}

/**
 * Traz a conta do .env (PAGE_ID/PAGE_ACCESS_TOKEN) para a tabela, e cola as
 * regras/eventos antigos a ela. So corre uma vez; depois as contas gerem-se
 * pelo painel. Sem isto, tudo o que ja existe ficava orfao ao passar a
 * multi-conta.
 */
export function migrarContaDoEnv({ page_id, page_token, nome = "" } = {}) {
  if (!page_id || !page_token) return null;
  const id = upsertAccount({ nome, page_id, page_token });
  if (!id) return null;
  try {
    // Tudo o que nao tem conta (0) era desta — passa a pertencer-lhe.
    db.prepare("UPDATE automation_rules SET account_id = ? WHERE COALESCE(account_id,0) = 0").run(id);
    db.prepare("UPDATE automation_events SET account_id = ? WHERE COALESCE(account_id,0) = 0").run(id);
  } catch (err) {
    console.error("[db] migrarContaDoEnv:", err.message);
  }
  return id;
}

// ----- Regras ----------------------------------------------------------------

/** Lista regras (opcionalmente por plataforma e/ou só ativas). */
export function listRules({ platform = "", activeOnly = false, accountId = 0 } = {}) {
  try {
    const where = [];
    const params = [];
    if (platform) { where.push("platform = ?"); params.push(platform); }
    if (accountId) { where.push("account_id = ?"); params.push(Number(accountId)); }
    if (activeOnly) where.push("active = 1");
    const w = where.length ? "WHERE " + where.join(" AND ") : "";
    return db.prepare(`SELECT * FROM automation_rules ${w} ORDER BY created DESC`).all(...params);
  } catch (err) {
    console.error("[db] listRules:", err.message);
    return [];
  }
}

/** Uma regra pelo id. */
export function getRule(id) {
  try {
    return db.prepare("SELECT * FROM automation_rules WHERE id = ?").get(Number(id)) || null;
  } catch {
    return null;
  }
}

/** Cria uma regra nova. Devolve o id criado (ou null). */
export function createRule({ platform, keyword, match_type = "contains", reply_public = "", dm_text = "", active = 1, strategy = "", step_label = "", media_id = "", replies_json = "", once_per_user = 0, dm_kind = "text", dm_btn_label = "", dm_btn_url = "", account_id = 0, require_follow = 0, dm_sem_seguir = "" } = {}) {
  try {
    const now = Math.floor(Date.now() / 1000);
    const info = db
      .prepare(
        `INSERT INTO automation_rules(platform, keyword, match_type, reply_public, dm_text, active, strategy, step_label, media_id, replies_json, once_per_user, dm_kind, dm_btn_label, dm_btn_url, account_id, require_follow, dm_sem_seguir, created, updated)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(platform, keyword, match_type, reply_public || "", dm_text || "", active ? 1 : 0, String(strategy || "").slice(0, 40), String(step_label || "").slice(0, 60), String(media_id || ""), String(replies_json || ""), once_per_user ? 1 : 0, dm_kind === "button" ? "button" : "text", String(dm_btn_label || "").slice(0, 20), String(dm_btn_url || ""), Number(account_id) || 0, require_follow ? 1 : 0, String(dm_sem_seguir || ""), now, now);
    return Number(info.lastInsertRowid);
  } catch (err) {
    console.error("[db] createRule:", err.message);
    return null;
  }
}

/** Atualiza campos de uma regra (só os fornecidos). Devolve true se mudou algo. */
export function updateRule(id, fields = {}) {
  const allowed = ["platform", "keyword", "match_type", "reply_public", "dm_text", "active", "strategy", "step_label", "media_id", "replies_json", "once_per_user", "dm_kind", "dm_btn_label", "dm_btn_url", "account_id", "require_follow", "dm_sem_seguir"];
  const bool = new Set(["active", "once_per_user"]);
  const sets = [];
  const params = [];
  for (const k of allowed) {
    if (k in fields) {
      sets.push(`${k} = ?`);
      params.push(bool.has(k) ? (fields[k] ? 1 : 0) : fields[k]);
    }
  }
  if (!sets.length) return false;
  sets.push("updated = ?");
  params.push(Math.floor(Date.now() / 1000), Number(id));
  try {
    const info = db.prepare(`UPDATE automation_rules SET ${sets.join(", ")} WHERE id = ?`).run(...params);
    return info.changes > 0;
  } catch (err) {
    console.error("[db] updateRule:", err.message);
    return false;
  }
}

/** Apaga uma regra. */
export function deleteRule(id) {
  try {
    return db.prepare("DELETE FROM automation_rules WHERE id = ?").run(Number(id)).changes > 0;
  } catch (err) {
    console.error("[db] deleteRule:", err.message);
    return false;
  }
}

/** Normaliza para comparação: minúsculas, sem acentos, sem espaços à volta.
 *  Assim "Açúcar" casa com "ACUCAR" e "quero" com "QUERO". */
function norm(s) {
  return String(s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim();
}

/**
 * Encontra a PRIMEIRA regra ativa da plataforma cuja palavra-chave casa com o
 * texto do comentário. `match_type`: contains (defeito) | exact | starts.
 * A palavra-chave pode ter VARIAÇÕES separadas por vírgula ("QUERO, KERO") —
 * basta uma delas bater. Ignora maiúsculas e acentos.
 *
 * `mediaId` é a publicação onde o comentário foi feito. As regras presas a uma
 * publicação (media_id preenchido) só disparam nessa; as que têm media_id vazio
 * valem para todas. As específicas ganham sempre às gerais — assim podes ter
 * "receita" a apontar para links diferentes em publicações diferentes.
 */
export function matchRule(platform, text, mediaId = "", accountId = 0) {
  const t = norm(text);
  if (!t) return null;
  let rules;
  try {
    rules = accountId
      ? db
          .prepare(
            "SELECT * FROM automation_rules WHERE platform = ? AND active = 1 AND account_id = ? ORDER BY created ASC"
          )
          .all(platform, Number(accountId))
      : db
          .prepare("SELECT * FROM automation_rules WHERE platform = ? AND active = 1 ORDER BY created ASC")
          .all(platform);
  } catch (err) {
    console.error("[db] matchRule:", err.message);
    return null;
  }
  const casa = (r) => {
    const variants = String(r.keyword || "").split(",").map(norm).filter(Boolean);
    return variants.some((kw) =>
      r.match_type === "exact" ? t === kw :
      r.match_type === "starts" ? t.startsWith(kw) :
      t.includes(kw)
    );
  };
  // 1ª volta: regras desta publicacao. 2ª volta: regras gerais.
  if (mediaId) {
    for (const r of rules) if (r.media_id && r.media_id === mediaId && casa(r)) return r;
  }
  for (const r of rules) if (!r.media_id && casa(r)) return r;
  return null;
}

// ----- Eventos (dedup + registo) ----------------------------------------------

/**
 * Reivindica o tratamento de um comentário. Insere o evento (chave
 * '{platform}:{comment_id}') e devolve TRUE só na PRIMEIRA vez. Se o comentário
 * já foi tratado (ou a Meta reenviou o webhook), devolve FALSE. Atómico.
 */
export function claimAutomation(platform, commentId, ruleId, { username = "", strategy = "", accountId = 0 } = {}) {
  try {
    const info = db
      .prepare(
        `INSERT OR IGNORE INTO automation_events(id, platform, comment_id, rule_id, username, strategy, account_id, created)
         VALUES(?,?,?,?,?,?,?,?)`
      )
      .run(
        `${platform}:${commentId}`,
        platform,
        commentId,
        Number(ruleId) || null,
        String(username || "").slice(0, 80),
        String(strategy || "").slice(0, 40),
        Number(accountId) || 0,
        Math.floor(Date.now() / 1000)
      );
    return info.changes > 0;
  } catch (err) {
    console.error("[db] claimAutomation:", err.message);
    return false;
  }
}

/** Este comentario ja foi tratado alguma vez? (usado ao recuperar antigos) */
export function jaTratadoComentario(platform, commentId) {
  try {
    return Boolean(
      db.prepare("SELECT 1 FROM automation_events WHERE id = ?").get(`${platform}:${commentId}`)
    );
  } catch {
    return false;
  }
}

/**
 * Esta pessoa ja foi atendida por esta regra? Usado pela opcao "responder a
 * cada pessoa so uma vez" — evita encher de respostas quem comenta varias vezes.
 */
export function jaAtendido(ruleId, username) {
  if (!ruleId || !username) return false;
  try {
    return Boolean(
      db
        .prepare("SELECT 1 FROM automation_events WHERE rule_id = ? AND username = ? LIMIT 1")
        .get(Number(ruleId), String(username))
    );
  } catch {
    return false;
  }
}

// ----- Links rastreados (/r/{token}) ------------------------------------------

/** Associa um link rastreado ao evento (token único + destino original). */
export function setEventLink(platform, commentId, token, url) {
  try {
    db.prepare("UPDATE automation_events SET link_token = ?, link_url = ? WHERE id = ?")
      .run(token, String(url).slice(0, 500), `${platform}:${commentId}`);
  } catch (err) {
    console.error("[db] setEventLink:", err.message);
  }
}

/** Evento pelo token do link (para o redirecionamento). */
export function getEventByToken(token) {
  try {
    return db.prepare("SELECT * FROM automation_events WHERE link_token = ?").get(String(token)) || null;
  } catch {
    return null;
  }
}

/**
 * Marca a conversão (venda) do clique com este token. Idempotente: só a
 * PRIMEIRA chamada conta — repetições do webhook não duplicam a venda.
 * Devolve o evento atualizado, ou null se o token não existir.
 */
export function markConversion(token, amountCents) {
  try {
    const ev = getEventByToken(token);
    if (!ev) return null;
    db.prepare(
      `UPDATE automation_events
          SET purchased_at = COALESCE(purchased_at, ?),
              purchase_amount = COALESCE(purchase_amount, ?)
        WHERE id = ?`
    ).run(Math.floor(Date.now() / 1000), Math.max(0, Number(amountCents) || 0), ev.id);
    return getEventByToken(token);
  } catch (err) {
    console.error("[db] markConversion:", err.message);
    return null;
  }
}

/**
 * Reclassifica eventos antigos sem estratégia com a estratégia ATUAL da regra
 * que os gerou (via rule_id). Idempotente — só toca em eventos sem estratégia
 * cujo rule tem uma definida. Devolve quantos foram reclassificados.
 */
export function backfillEventStrategies() {
  try {
    const info = db
      .prepare(
        `UPDATE automation_events
            SET strategy = (SELECT r.strategy FROM automation_rules r WHERE r.id = automation_events.rule_id)
          WHERE (strategy IS NULL OR strategy = '')
            AND rule_id IN (SELECT id FROM automation_rules WHERE strategy IS NOT NULL AND strategy <> '')`
      )
      .run();
    return info.changes || 0;
  } catch (err) {
    console.error("[db] backfillEventStrategies:", err.message);
    return 0;
  }
}

/** Zera todas as contagens de cliques (limpeza de falsos positivos de bots). */
export function resetClicks() {
  try {
    db.exec("UPDATE automation_events SET clicks = 0, first_click = NULL");
    return true;
  } catch (err) {
    console.error("[db] resetClicks:", err.message);
    return false;
  }
}

/** Regista uma abertura do link. Devolve o evento (ou null se token inválido). */
export function recordLinkClick(token) {
  try {
    const ev = getEventByToken(token);
    if (!ev) return null;
    db.prepare(
      "UPDATE automation_events SET clicks = COALESCE(clicks,0) + 1, first_click = COALESCE(first_click, ?) WHERE id = ?"
    ).run(Math.floor(Date.now() / 1000), ev.id);
    return ev;
  } catch (err) {
    console.error("[db] recordLinkClick:", err.message);
    return null;
  }
}

/**
 * Regista uma etapa do funil na página da receita/vendas (via /px.js).
 *  step "cta"   -> clicou "ver as 500 receitas"
 *  step "sales" -> chegou à página de vendas
 * Devolve o evento, ou null se o token não existir.
 */
export function recordFunnelStep(token, step) {
  const col = step === "cta" ? "cta_clicks" : step === "sales" ? "sales_views" : null;
  if (!col) return null;
  try {
    const ev = getEventByToken(token);
    if (!ev) return null;
    db.prepare(`UPDATE automation_events SET ${col} = COALESCE(${col},0) + 1 WHERE id = ?`).run(ev.id);
    return ev;
  } catch (err) {
    console.error("[db] recordFunnelStep:", err.message);
    return null;
  }
}

/** Regista o resultado do tratamento de um comentário (após responder). */
export function finishAutomation(platform, commentId, { did_public = 0, did_dm = 0, ok = 1, error = null, held_follow = 0 } = {}) {
  try {
    db.prepare(
      `UPDATE automation_events SET did_public = ?, did_dm = ?, ok = ?, error = ?, held_follow = ? WHERE id = ?`
    ).run(did_public ? 1 : 0, did_dm ? 1 : 0, ok ? 1 : 0, error, held_follow ? 1 : 0, `${platform}:${commentId}`);
  } catch (err) {
    console.error("[db] finishAutomation:", err.message);
  }
}

/**
 * Numeros de cada perfil, para a visao geral conseguir mostrar os perfis lado
 * a lado em vez de um total unico onde nao se percebe quem fez o que.
 */
export function statsPorConta({ since = 0 } = {}) {
  const desde = Number(since) || 0;
  try {
    const rows = db
      .prepare(
        `SELECT COALESCE(account_id,0) AS account_id,
                COUNT(*) AS total,
                COALESCE(SUM(did_dm), 0) AS dms,
                COALESCE(SUM(did_public), 0) AS publics,
                SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS errors,
                SUM(CASE WHEN link_token IS NOT NULL THEN 1 ELSE 0 END) AS with_link,
                SUM(CASE WHEN COALESCE(clicks,0) > 0 THEN 1 ELSE 0 END) AS clicked,
                SUM(CASE WHEN COALESCE(held_follow,0) = 1 THEN 1 ELSE 0 END) AS held_follow,
                SUM(CASE WHEN purchased_at IS NOT NULL THEN 1 ELSE 0 END) AS purchases,
                COALESCE(SUM(purchase_amount), 0) AS revenue
           FROM automation_events
          ${desde ? "WHERE created >= ?" : ""}
          GROUP BY 1`
      )
      .all(...(desde ? [desde] : []));
    const out = {};
    for (const r of rows) {
      out[r.account_id] = {
        total: r.total || 0,
        dms: r.dms || 0,
        publics: r.publics || 0,
        errors: r.errors || 0,
        withLink: r.with_link || 0,
        clicked: r.clicked || 0,
        heldFollow: r.held_follow || 0,
        purchases: r.purchases || 0,
        revenue: r.revenue || 0,
      };
    }
    return out;
  } catch (err) {
    console.error("[db] statsPorConta:", err.message);
    return {};
  }
}

/** Contagens agregadas para os KPIs do dashboard. */
export function automationStats({ since = 0, accountId = 0 } = {}) {
  try {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const todaySec = Math.floor(startOfDay.getTime() / 1000);
    // Periodo escolhido no painel (hoje / 7 dias / 30 dias / desde sempre).
    const desde = Number(since) || 0;
    const conta = Number(accountId) || 0;
    // Condicoes acumuladas: periodo e/ou conta.
    const cond = [];
    const p = [];
    if (desde) { cond.push("created >= ?"); p.push(desde); }
    if (conta) { cond.push("account_id = ?"); p.push(conta); }
    const filtro = cond.length ? "WHERE " + cond.join(" AND ") : "";
    const r = db
      .prepare(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(did_dm), 0)     AS dms,
                COALESCE(SUM(did_public), 0) AS publics,
                SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END)         AS errors,
                SUM(CASE WHEN created >= ? THEN 1 ELSE 0 END)   AS today,
                SUM(CASE WHEN link_token IS NOT NULL THEN 1 ELSE 0 END) AS with_link,
                SUM(CASE WHEN COALESCE(clicks,0) > 0 THEN 1 ELSE 0 END) AS clicked,
                SUM(CASE WHEN COALESCE(cta_clicks,0) > 0 THEN 1 ELSE 0 END) AS cta,
                SUM(CASE WHEN COALESCE(sales_views,0) > 0 THEN 1 ELSE 0 END) AS sales,
                SUM(CASE WHEN purchased_at IS NOT NULL THEN 1 ELSE 0 END) AS purchases,
                SUM(CASE WHEN COALESCE(held_follow,0) = 1 THEN 1 ELSE 0 END) AS held_follow,
                COALESCE(SUM(purchase_amount), 0) AS revenue
           FROM automation_events ${filtro}`
      )
      .get(todaySec, ...p);
    // Repartição do funil por estratégia (Receita, Quiz, ...). Eventos sem
    // estratégia entram como "Geral".
    const perStrat = db
      .prepare(
        `SELECT COALESCE(NULLIF(strategy,''),'Geral') AS strategy,
                SUM(CASE WHEN link_token IS NOT NULL THEN 1 ELSE 0 END) AS with_link,
                SUM(CASE WHEN COALESCE(clicks,0) > 0 THEN 1 ELSE 0 END) AS clicked,
                SUM(CASE WHEN COALESCE(cta_clicks,0) > 0 THEN 1 ELSE 0 END) AS cta,
                SUM(CASE WHEN COALESCE(sales_views,0) > 0 THEN 1 ELSE 0 END) AS sales,
                SUM(CASE WHEN purchased_at IS NOT NULL THEN 1 ELSE 0 END) AS purchases,
                COALESCE(SUM(purchase_amount), 0) AS revenue
           FROM automation_events
          WHERE link_token IS NOT NULL ${cond.length ? "AND " + cond.join(" AND ") : ""}
          GROUP BY 1 ORDER BY with_link DESC`
      )
      .all(...p);
    // Nome do passo intermédio por estratégia (o mais recente definido numa regra).
    const labelRows = db
      .prepare(
        `SELECT COALESCE(NULLIF(strategy,''),'Geral') AS strategy, step_label
           FROM automation_rules WHERE step_label <> '' ORDER BY updated DESC`
      )
      .all();
    const labelMap = {};
    for (const row of labelRows) if (!(row.strategy in labelMap)) labelMap[row.strategy] = row.step_label;

    const byStrategy = perStrat.map((p) => ({
      strategy: p.strategy,
      stepLabel: labelMap[p.strategy] || "",
      withLink: p.with_link || 0,
      clicked: p.clicked || 0,
      cta: p.cta || 0,
      sales: p.sales || 0,
      purchases: p.purchases || 0,
      revenue: p.revenue || 0,
    }));

    // Junta estratégias definidas em regras que ainda não têm eventos, para o
    // seletor aparecer assim que etiquetas uma automação (mesmo sem dados).
    const present = new Set(byStrategy.map((x) => x.strategy));
    const ruleStrats = db
      .prepare("SELECT DISTINCT strategy FROM automation_rules WHERE strategy IS NOT NULL AND strategy <> ''")
      .all();
    for (const { strategy } of ruleStrats) {
      if (!present.has(strategy)) {
        byStrategy.push({ strategy, stepLabel: labelMap[strategy] || "", withLink: 0, clicked: 0, cta: 0, sales: 0, purchases: 0, revenue: 0 });
      }
    }

    // Mesmas contas, mas separadas por rede (Instagram vs Facebook).
    const perPlat = db
      .prepare(
        `SELECT platform,
                COUNT(*) AS total,
                COALESCE(SUM(did_dm), 0)     AS dms,
                COALESCE(SUM(did_public), 0) AS publics,
                SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END)       AS errors,
                SUM(CASE WHEN created >= ? THEN 1 ELSE 0 END) AS today,
                SUM(CASE WHEN link_token IS NOT NULL THEN 1 ELSE 0 END) AS with_link,
                SUM(CASE WHEN COALESCE(clicks,0) > 0 THEN 1 ELSE 0 END) AS clicked,
                SUM(CASE WHEN purchased_at IS NOT NULL THEN 1 ELSE 0 END) AS purchases,
                SUM(CASE WHEN COALESCE(held_follow,0) = 1 THEN 1 ELSE 0 END) AS held_follow,
                COALESCE(SUM(purchase_amount), 0) AS revenue
           FROM automation_events ${filtro} GROUP BY platform`
      )
      .all(todaySec, ...p);
    const byPlatform = {};
    for (const p of perPlat) {
      byPlatform[p.platform || "?"] = {
        total: p.total || 0,
        dms: p.dms || 0,
        publics: p.publics || 0,
        errors: p.errors || 0,
        today: p.today || 0,
        withLink: p.with_link || 0,
        clicked: p.clicked || 0,
        purchases: p.purchases || 0,
        heldFollow: p.held_follow || 0,
        revenue: p.revenue || 0,
      };
    }

    // Últimos 14 dias, por dia e por rede — alimenta o gráfico do painel.
    const since14 = todaySec - 13 * 86400;
    const serieRows = db
      .prepare(
        `SELECT platform, CAST((created - ?) / 86400 AS INTEGER) AS dia, COUNT(*) AS n
           FROM automation_events WHERE created >= ? GROUP BY 1, 2`
      )
      .all(since14, since14);
    const serie = Array.from({ length: 14 }, (_, i) => ({
      dia: since14 + i * 86400,
      ig: 0,
      fb: 0,
    }));
    for (const row of serieRows) {
      const slot = serie[row.dia];
      if (slot && (row.platform === "ig" || row.platform === "fb")) slot[row.platform] = row.n || 0;
    }

    return {
      total: r.total || 0,
      dms: r.dms || 0,
      publics: r.publics || 0,
      errors: r.errors || 0,
      today: r.today || 0,
      withLink: r.with_link || 0,
      clicked: r.clicked || 0,
      cta: r.cta || 0,
      sales: r.sales || 0,
      purchases: r.purchases || 0,
      heldFollow: r.held_follow || 0,
      revenue: r.revenue || 0,
      byStrategy,
      byPlatform,
      serie,
    };
  } catch (err) {
    console.error("[db] automationStats:", err.message);
    return { total: 0, dms: 0, publics: 0, errors: 0, today: 0, withLink: 0, clicked: 0, cta: 0, sales: 0, purchases: 0, revenue: 0, byStrategy: [] };
  }
}

/** Últimos eventos de automação (para o dashboard). */
export function listAutomationEvents({ limit = 60, accountId = 0 } = {}) {
  try {
    return accountId
      ? db
          .prepare("SELECT * FROM automation_events WHERE account_id = ? ORDER BY created DESC LIMIT ?")
          .all(Number(accountId), Number(limit) || 60)
      : db
          .prepare("SELECT * FROM automation_events ORDER BY created DESC LIMIT ?")
          .all(Number(limit) || 60);
  } catch (err) {
    console.error("[db] listAutomationEvents:", err.message);
    return [];
  }
}
