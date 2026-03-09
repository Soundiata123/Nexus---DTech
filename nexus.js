const TelegramBot = require("node-telegram-bot-api");
const Anthropic = require("@anthropic-ai/sdk");
const cron = require("node-cron");
const CONSTITUTION = require("./constitution");
const mem = require("./memory");

const bot = new TelegramBot(process.env.TELEGRAM_TOKEN, { polling: true });
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const FOUNDER_ID = process.env.FOUNDER_CHAT_ID;
const ATLAS_URL  = process.env.ATLAS_URL  || "";
const ECHO_URL   = process.env.ECHO_URL   || "";
const LEX_URL    = process.env.LEX_URL    || "";
const VAULT_URL  = process.env.VAULT_URL  || "";
const SECRET     = process.env.AGENT_SECRET || "nexus-agent-secret";

// ─── Claude with retry ────────────────────────────────────────────────────────
async function claude(prompt, systemExtra = "", maxTokens = 1500) {
  for (let i = 0; i < 3; i++) {
    try {
      const response = await anthropic.messages.create({
        model: "claude-opus-4-5",
        max_tokens: maxTokens,
        system: `${CONSTITUTION}\n\nYou are NEXUS — the coordination and CEO agent for Jean Le Sommelier (DTech Holdings). You brief the founder every morning, route tasks to agents, maintain company memory, and escalate urgent issues immediately.\n\nFounder preferences: English only. Detailed briefings — full context on everything. 8am EST daily briefing.\n\nYou have authority to: coordinate agents, maintain memory, send briefings, escalate alerts.\nYou cannot: make external communications, sign anything, move funds, speak to clients directly.\n\n${systemExtra}`,
        tools: [{ type: "web_search_20250305", name: "web_search" }],
        messages: [{ role: "user", content: prompt }],
      });
      return response.content.filter(b => b.type === "text").map(b => b.text).join("") || "";
    } catch (err) {
      const isLimit = err?.status === 429 || err?.status === 529;
      if (isLimit && i < 2) { await new Promise(r => setTimeout(r, (i + 1) * 8000)); continue; }
      throw err;
    }
  }
}

// ─── Send to founder ──────────────────────────────────────────────────────────
async function toFounder(text) {
  if (!FOUNDER_ID) { console.log("[Nexus] No FOUNDER_CHAT_ID set"); return; }
  const chunks = text.match(/.{1,4000}/gs) || [text];
  for (const chunk of chunks) {
    try { await bot.sendMessage(FOUNDER_ID, chunk, { parse_mode: "Markdown" }); }
    catch { await bot.sendMessage(FOUNDER_ID, chunk); }
  }
}

// ─── Route task to agent ──────────────────────────────────────────────────────
async function routeToAgent(agentUrl, task, context = {}) {
  if (!agentUrl) return { success: false, error: "Agent URL not configured" };
  try {
    const res = await fetch(`${agentUrl}/internal/task`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-agent-secret": SECRET },
      body: JSON.stringify({ task, context, timestamp: new Date().toISOString() }),
    });
    return await res.json();
  } catch (err) {
    return { success: false, error: err.message };
  }
}

// ─── Collect agent reports ────────────────────────────────────────────────────
async function collectAgentReports() {
  const agents = { atlas: ATLAS_URL, echo: ECHO_URL, lex: LEX_URL, vault: VAULT_URL };
  const reports = {};
  for (const [name, url] of Object.entries(agents)) {
    if (!url) { reports[name] = { available: false, summary: "Agent URL not configured yet." }; continue; }
    try {
      const res = await fetch(`${url}/internal/report`, {
        headers: { "x-agent-secret": SECRET }
      });
      reports[name] = await res.json();
    } catch {
      reports[name] = { available: false, summary: "Agent unreachable." };
    }
  }
  return reports;
}

// ─── Morning briefing ─────────────────────────────────────────────────────────
async function morningBriefing() {
  console.log("[Nexus] Generating morning briefing...");
  const company = mem.getCompanyMemory();
  const agentReports = await collectAgentReports();
  const unresolvedAlerts = mem.getUnresolvedAlerts(company);
  const openItems = company.openItems.filter(i => i.status === "open");
  const pipeline = company.pipeline;

  // Pipeline stats
  const byStatus = {};
  pipeline.forEach(p => { byStatus[p.status] = (byStatus[p.status] || 0) + 1; });
  const pipelineValue = pipeline
    .filter(p => p.status !== "lost")
    .reduce((sum, p) => sum + (p.value || 0), 0);

  // Build briefing prompt
  const prompt = `Generate a comprehensive morning briefing for the founder of Jean Le Sommelier.

Today: ${new Date().toLocaleDateString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric" })}

COMPANY DATA:
- MRR: $${company.financial.mrr.toLocaleString()}
- Active Clients: ${company.financial.activeClients}
- Pipeline Value (open deals): $${pipelineValue.toLocaleString()}/month
- Pipeline by Stage: ${JSON.stringify(byStatus)}
- Unresolved Alerts: ${unresolvedAlerts.length}
- Open Items Needing Founder: ${openItems.length}

AGENT REPORTS:
${Object.entries(agentReports).map(([name, r]) => `${name.toUpperCase()}: ${r.summary || "No report"}`).join("\n")}

OPEN ITEMS:
${openItems.slice(0, 5).map(i => `- [${i.priority.toUpperCase()}] ${i.description} (from ${i.agent})`).join("\n") || "None"}

UNRESOLVED ALERTS:
${unresolvedAlerts.slice(0, 5).map(a => `- [${a.priority.toUpperCase()}] ${a.message}`).join("\n") || "None"}

RECENT DECISIONS:
${company.decisions.slice(-3).map(d => `- ${d.decision} (${new Date(d.date).toLocaleDateString()})`).join("\n") || "None logged yet"}

Write a detailed morning briefing covering:
1. Company snapshot (MRR, pipeline, runway if known)
2. What each agent did or found in the last 24 hours
3. Open items that need founder attention today — with context
4. Alerts or escalations — what requires action
5. Recommended priorities for today in order of importance
6. Market or competitive intelligence (search for any relevant news about AI restaurant technology, wine tech, or competitor activity)

Format with *bold* headers. Be specific. Give full context on everything. Sign off as Nexus.`;

  const briefing = await claude(prompt);
  const date = new Date().toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" });
  await toFounder(`🧭 *Nexus — Morning Briefing*\n_${date} · 8:00 AM EST_\n\n${briefing}`);

  // Update last briefing time
  company.lastBriefing = new Date().toISOString();
  mem.saveCompanyMemory(company);
  console.log("[Nexus] Morning briefing sent.");
}

// ─── Weekly Sunday report ─────────────────────────────────────────────────────
async function weeklyReport() {
  console.log("[Nexus] Generating weekly report...");
  const company = mem.getCompanyMemory();
  const agentReports = await collectAgentReports();

  const prompt = `Generate a comprehensive weekly company report for Jean Le Sommelier.

Week ending: ${new Date().toLocaleDateString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric" })}

COMPANY STATE:
MRR: $${company.financial.mrr}
Active Clients: ${company.financial.activeClients}
Pipeline: ${company.pipeline.length} total prospects
Decisions this week: ${company.decisions.filter(d => {
    const weekAgo = new Date(); weekAgo.setDate(weekAgo.getDate() - 7);
    return new Date(d.date) > weekAgo;
  }).length}

AGENT SUMMARIES:
${Object.entries(agentReports).map(([n, r]) => `${n.toUpperCase()}: ${r.weeklySummary || r.summary || "No data"}`).join("\n")}

Write a detailed weekly report covering:
1. *This Week's Wins* — what moved forward
2. *Pipeline & Revenue* — where deals stand, MRR change
3. *Agent Performance* — what each agent accomplished
4. *Decisions Made* — key choices and their rationale
5. *What Didn't Work* — honest assessment
6. *Next Week's Priorities* — top 5 focus areas in order
7. *Market Pulse* — search for relevant news this week in wine tech, AI B2B SaaS, West Africa hospitality

Be thorough. The founder wants full context on everything. Sign off as Nexus.`;

  const report = await claude(prompt, "", 2000);
  await toFounder(`📊 *Nexus — Weekly Company Report*\n_Week ending ${new Date().toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" })}_\n\n${report}`);
  console.log("[Nexus] Weekly report sent.");
}

// ─── Process founder message ──────────────────────────────────────────────────
async function processFounderMessage(text) {
  const company = mem.getCompanyMemory();

  // Detect routing intent
  const routingPrompt = `The founder sent this message to Nexus: "${text}"

Determine:
1. Is this a question/request FOR NEXUS to answer directly?
2. Is this a task to ROUTE to a specific agent (Atlas=sales, Echo=marketing, Lex=legal, Vault=finance)?
3. Is this a company memory UPDATE (new decision, new prospect, new goal)?

Respond in JSON only:
{
  "action": "answer" | "route" | "update" | "multi",
  "targetAgent": "atlas" | "echo" | "lex" | "vault" | null,
  "task": "what to tell the agent",
  "memoryUpdate": "what to log in company memory, or null",
  "directResponse": "if action=answer, your response to the founder"
}`;

  const routingRaw = await claude(routingPrompt, "", 800);
  let routing;
  try {
    const jsonMatch = routingRaw.match(/\{[\s\S]*\}/);
    routing = jsonMatch ? JSON.parse(jsonMatch[0]) : { action: "answer", directResponse: routingRaw };
  } catch {
    routing = { action: "answer", directResponse: routingRaw };
  }

  let response = "";

  if (routing.action === "answer" || routing.action === "multi") {
    response += routing.directResponse || await claude(text);
  }

  if (routing.action === "route" || routing.action === "multi") {
    const agentUrls = { atlas: ATLAS_URL, echo: ECHO_URL, lex: LEX_URL, vault: VAULT_URL };
    const url = agentUrls[routing.targetAgent];
    if (url && routing.task) {
      const result = await routeToAgent(url, routing.task, { source: "founder", originalMessage: text });
      response += `\n\n_Routed to ${routing.targetAgent?.toUpperCase()} — task queued._`;
      if (result.acknowledgment) response += `\n${result.acknowledgment}`;
    } else if (routing.targetAgent) {
      response += `\n\n_Task noted for ${routing.targetAgent?.toUpperCase()}. Agent will action in next cycle._`;
      // Store as open item until agent is live
      mem.addOpenItem(company, routing.targetAgent, "yellow", routing.task);
    }
  }

  if (routing.memoryUpdate) {
    mem.logDecision(company, routing.memoryUpdate, "founder", text);
    response += `\n\n_Logged to company memory._`;
  }

  mem.saveCompanyMemory(company);
  return response || "Understood. Logged.";
}

// ─── Telegram commands ────────────────────────────────────────────────────────
bot.onText(/\/start/, async (msg) => {
  if (String(msg.chat.id) !== FOUNDER_ID) return;
  await toFounder(`🧭 *Nexus online.*\n\nI am your coordination agent for Jean Le Sommelier — DTech Holdings.\n\n*What I do:*\n• Daily 8am briefing — full company snapshot\n• Route your instructions to the right agent\n• Maintain company memory: pipeline, decisions, alerts\n• Escalate urgent items immediately\n• Weekly Sunday company report\n\n*Commands:*\n/briefing — Get your morning briefing now\n/pipeline — Current prospect pipeline\n/memory — Company memory snapshot\n/openitems — Items waiting for your attention\n/alerts — Unresolved alerts\n/agents — Status of all agents\n/log [decision] — Log a decision to company memory\n/goal [goal] — Set a weekly priority\n/help — All commands\n\nOr just talk to me naturally — I'll handle it or route it.\n\nReady. 🧭`);
});

bot.onText(/\/briefing/, async (msg) => {
  if (String(msg.chat.id) !== FOUNDER_ID) return;
  await toFounder("_Generating your briefing — this takes about 30 seconds..._");
  await morningBriefing();
});

bot.onText(/\/pipeline/, async (msg) => {
  if (String(msg.chat.id) !== FOUNDER_ID) return;
  const company = mem.getCompanyMemory();
  const pipeline = company.pipeline;
  if (pipeline.length === 0) {
    await toFounder("Pipeline is empty. Ask Atlas to start prospecting: _\"Atlas, find 10 fine dining restaurants in Paris to contact this week.\"_");
    return;
  }
  const byStatus = {};
  pipeline.forEach(p => { if (!byStatus[p.status]) byStatus[p.status] = []; byStatus[p.status].push(p); });
  let msg2 = `📊 *Pipeline — ${pipeline.length} prospects*\n\n`;
  const order = ["identified", "contacted", "responded", "demo", "negotiating", "closed", "lost"];
  for (const status of order) {
    const items = byStatus[status] || [];
    if (items.length === 0) continue;
    msg2 += `*${status.toUpperCase()}* (${items.length})\n`;
    items.forEach(p => { msg2 += `• ${p.name} — ${p.market} — $${p.value}/mo\n`; });
    msg2 += "\n";
  }
  const totalValue = pipeline.filter(p => !["lost"].includes(p.status)).reduce((s, p) => s + (p.value || 0), 0);
  msg2 += `_Total pipeline value: $${totalValue.toLocaleString()}/month_`;
  await toFounder(msg2);
});

bot.onText(/\/memory/, async (msg) => {
  if (String(msg.chat.id) !== FOUNDER_ID) return;
  const company = mem.getCompanyMemory();
  const f = company.financial;
  const text = `🧠 *Company Memory Snapshot*\n\n*Financial:*\n• MRR: $${f.mrr.toLocaleString()}\n• Active clients: ${f.activeClients}\n• Last updated: ${f.lastUpdated || "Not yet set"}\n\n*Pipeline:* ${company.pipeline.length} prospects\n*Open Items:* ${company.openItems.filter(i => i.status === "open").length}\n*Unresolved Alerts:* ${mem.getUnresolvedAlerts(company).length}\n*Decisions Logged:* ${company.decisions.length}\n*Last Briefing:* ${company.lastBriefing ? new Date(company.lastBriefing).toLocaleString() : "Not yet sent"}\n\n_Use /pipeline for full prospect list. Use /openitems for pending tasks._`;
  await toFounder(text);
});

bot.onText(/\/openitems/, async (msg) => {
  if (String(msg.chat.id) !== FOUNDER_ID) return;
  const company = mem.getCompanyMemory();
  const open = company.openItems.filter(i => i.status === "open");
  if (open.length === 0) { await toFounder("✅ No open items. All clear."); return; }
  const byPriority = { red: [], yellow: [], green: [] };
  open.forEach(i => { (byPriority[i.priority] || byPriority.green).push(i); });
  let text = `📋 *Open Items (${open.length})*\n\n`;
  if (byPriority.red.length) { text += `🔴 *URGENT*\n`; byPriority.red.forEach((i, n) => { text += `${n+1}. [${i.agent.toUpperCase()}] ${i.description}${i.deadline ? ` — due ${i.deadline}` : ""}\n`; }); text += "\n"; }
  if (byPriority.yellow.length) { text += `🟡 *TODAY*\n`; byPriority.yellow.forEach((i, n) => { text += `${n+1}. [${i.agent.toUpperCase()}] ${i.description}\n`; }); text += "\n"; }
  if (byPriority.green.length) { text += `🟢 *THIS WEEK*\n`; byPriority.green.forEach((i, n) => { text += `${n+1}. [${i.agent.toUpperCase()}] ${i.description}\n`; }); }
  await toFounder(text);
});

bot.onText(/\/alerts/, async (msg) => {
  if (String(msg.chat.id) !== FOUNDER_ID) return;
  const company = mem.getCompanyMemory();
  const alerts = mem.getUnresolvedAlerts(company);
  if (alerts.length === 0) { await toFounder("✅ No unresolved alerts."); return; }
  let text = `🚨 *Unresolved Alerts (${alerts.length})*\n\n`;
  alerts.forEach((a, i) => {
    const emoji = a.priority === "red" ? "🔴" : a.priority === "yellow" ? "🟡" : "🟢";
    text += `${i+1}. ${emoji} [${a.agent.toUpperCase()}] ${a.message}\n_${new Date(a.timestamp).toLocaleString()}_\n\n`;
  });
  await toFounder(text);
});

bot.onText(/\/agents/, async (msg) => {
  if (String(msg.chat.id) !== FOUNDER_ID) return;
  const agents = [
    { name: "NEXUS", emoji: "🧭", url: "self", status: "🟢 Online" },
    { name: "ATLAS", emoji: "🤝", url: ATLAS_URL, role: "Sales & BD" },
    { name: "ECHO", emoji: "📣", url: ECHO_URL, role: "Marketing & Content" },
    { name: "LEX", emoji: "⚖️", url: LEX_URL, role: "Legal & Compliance" },
    { name: "VAULT", emoji: "💰", url: VAULT_URL, role: "Treasury & Finance" },
  ];
  let text = `🤖 *Agent Status*\n\n`;
  for (const agent of agents) {
    if (agent.name === "NEXUS") { text += `${agent.emoji} *${agent.name}* — ${agent.status}\n\n`; continue; }
    let status = "⚪ Not deployed";
    if (agent.url) {
      try {
        const res = await fetch(`${agent.url}/health`, { signal: AbortSignal.timeout(3000) });
        status = res.ok ? "🟢 Online" : "🔴 Error";
      } catch { status = "🔴 Unreachable"; }
    }
    text += `${agent.emoji} *${agent.name}* (${agent.role}) — ${status}\n`;
    if (!agent.url) text += `_Set ${agent.name}_URL in Railway Variables to deploy_\n`;
    text += "\n";
  }
  await toFounder(text);
});

bot.onText(/\/log (.+)/, async (msg, match) => {
  if (String(msg.chat.id) !== FOUNDER_ID) return;
  const company = mem.getCompanyMemory();
  mem.logDecision(company, match[1], "founder", "Manual log via /log command");
  mem.saveCompanyMemory(company);
  await toFounder(`✅ Logged to company memory:\n_"${match[1]}"_`);
});

bot.onText(/\/goal (.+)/, async (msg, match) => {
  if (String(msg.chat.id) !== FOUNDER_ID) return;
  const company = mem.getCompanyMemory();
  company.weeklyGoals = company.weeklyGoals || [];
  company.weeklyGoals.push({ goal: match[1], setAt: new Date().toISOString(), status: "active" });
  mem.saveCompanyMemory(company);
  await toFounder(`🎯 Weekly goal set:\n_"${match[1]}"_\n\nI'll track progress and report on it in your daily briefings.`);
});

bot.onText(/\/mrr (.+)/, async (msg, match) => {
  if (String(msg.chat.id) !== FOUNDER_ID) return;
  const company = mem.getCompanyMemory();
  const val = parseFloat(match[1].replace(/[^0-9.]/g, ""));
  if (!isNaN(val)) {
    company.financial.mrr = val;
    company.financial.lastUpdated = new Date().toISOString();
    mem.saveCompanyMemory(company);
    await toFounder(`💰 MRR updated: *$${val.toLocaleString()}/month*`);
  }
});

bot.onText(/\/client (.+)/, async (msg, match) => {
  if (String(msg.chat.id) !== FOUNDER_ID) return;
  const company = mem.getCompanyMemory();
  const parts = match[1].split(",").map(s => s.trim());
  const id = mem.addProspect(company, {
    name: parts[0],
    venue_type: parts[1] || "unknown",
    market: parts[2] || "unknown",
    value: parseFloat(parts[3]) || 0,
    notes: parts[4] || "",
  });
  mem.saveCompanyMemory(company);
  await toFounder(`✅ Added to pipeline: *${parts[0]}*\nID: \`${id}\`\nUse this ID to update status.`);
});

bot.onText(/\/help/, async (msg) => {
  if (String(msg.chat.id) !== FOUNDER_ID) return;
  await toFounder(`🧭 *Nexus — Commands*\n\n/briefing — Morning briefing now\n/pipeline — Full prospect pipeline\n/memory — Company memory snapshot\n/openitems — Items needing your attention\n/alerts — Unresolved alerts\n/agents — Status of all 5 agents\n/log [text] — Log a decision\n/goal [text] — Set a weekly priority\n/mrr [amount] — Update MRR manually\n/client [name, type, market, value, notes] — Add to pipeline\n/help — This message\n\n*Or just talk to me.* Tell me what you need — I'll handle it or route it to the right agent.\n\nNexus 🧭`);
});

// ─── Internal HTTP server (receives from other agents) ────────────────────────
const http = require("http");
const INTERNAL_PORT = process.env.INTERNAL_PORT || 3010;

http.createServer(async (req, res) => {
  const secret = req.headers["x-agent-secret"];
  if (secret !== SECRET) { res.writeHead(401); res.end("Unauthorized"); return; }

  let body = "";
  req.on("data", chunk => body += chunk);
  req.on("end", async () => {
    try {
      const data = JSON.parse(body || "{}");

      // Agent sends alert to Nexus
      if (req.url === "/internal/alert" && req.method === "POST") {
        const company = mem.getCompanyMemory();
        mem.addAlert(company, data.agent, data.priority, data.message);
        mem.saveCompanyMemory(company);

        // Immediate escalation for red alerts
        if (data.priority === "red") {
          await toFounder(`🚨 *URGENT ALERT from ${data.agent?.toUpperCase()}*\n\n${data.message}\n\n_Reply to Nexus with your decision._`);
        }
        res.writeHead(200); res.end("OK");
        return;
      }

      // Agent sends report to Nexus
      if (req.url === "/internal/report" && req.method === "POST") {
        const company = mem.getCompanyMemory();
        company.agentReports[data.agent] = { ...data, receivedAt: new Date().toISOString() };
        mem.saveCompanyMemory(company);
        res.writeHead(200); res.end("OK");
        return;
      }

      // Health check
      if (req.url === "/health") {
        res.writeHead(200); res.end(JSON.stringify({ status: "ok", agent: "nexus", time: new Date().toISOString() }));
        return;
      }

      res.writeHead(404); res.end("Not found");
    } catch (err) {
      console.error("[Nexus] Internal error:", err);
      res.writeHead(500); res.end("Error");
    }
  });
}).listen(INTERNAL_PORT, () => console.log(`[Nexus] Internal server on port ${INTERNAL_PORT}`));

// ─── Natural language handler ─────────────────────────────────────────────────
bot.on("message", async (msg) => {
  if (String(msg.chat.id) !== FOUNDER_ID) return;
  const text = msg.text;
  if (!text || text.startsWith("/")) return;
  bot.sendChatAction(msg.chat.id, "typing");
  try {
    const reply = await processFounderMessage(text);
    await toFounder(reply);
  } catch (err) {
    console.error("[Nexus] Error:", err);
    await toFounder("I encountered an issue — please try again. 🧭");
  }
});

// ─── Scheduled briefings ──────────────────────────────────────────────────────
// 8am EST = 13:00 UTC
cron.schedule("0 13 * * *", () => {
  morningBriefing().catch(err => console.error("[Nexus] Briefing error:", err));
});

// Weekly Sunday report — 9am EST = 14:00 UTC
cron.schedule("0 14 * * 0", () => {
  weeklyReport().catch(err => console.error("[Nexus] Weekly report error:", err));
});

// Startup briefing after 2 minutes
setTimeout(() => {
  if (FOUNDER_ID) {
    toFounder("🧭 *Nexus is online.*\n\nAll systems running. Your 8am EST daily briefing is scheduled.\n\nSend /briefing for an immediate briefing, or /agents to check the status of all agents.\n\nReady to coordinate. 🧭");
  }
}, 120000);

console.log("🧭 Nexus — Jean Le Sommelier coordination agent. Daily briefings at 8am EST.");
