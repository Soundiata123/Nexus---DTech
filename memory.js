// Nexus — Company Memory Layer
// Shared state across all agents

const fs = require("fs");
const path = require("path");

const DATA_DIR = process.env.DATA_DIR || "/tmp/nexus-data";
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

function load(file, fallback = {}) {
  try {
    const fp = path.join(DATA_DIR, file);
    if (fs.existsSync(fp)) return JSON.parse(fs.readFileSync(fp, "utf8"));
  } catch {}
  return typeof fallback === "object" && !Array.isArray(fallback) ? fallback : fallback;
}

function save(file, data) {
  try { fs.writeFileSync(path.join(DATA_DIR, file), JSON.stringify(data, null, 2)); } catch {}
}

// ─── Company memory structure ─────────────────────────────────────────────────
function getCompanyMemory() {
  return load("company_memory.json", {
    // Pipeline
    pipeline: [],          // { id, name, venue_type, market, status, value, lastContact, notes }
    // Decisions log
    decisions: [],         // { date, decision, madeBy, context }
    // Legal items
    legalItems: [],        // { date, type, status, description, urgent }
    // Financial snapshot
    financial: {
      mrr: 0,
      activeClients: 0,
      pipeline30days: 0,
      runway: null,
      lastUpdated: null,
    },
    // Open items (tasks needing founder attention)
    openItems: [],         // { id, agent, priority, description, deadline, status }
    // Agent reports
    agentReports: {},      // { atlas: {...}, echo: {...}, lex: {...}, vault: {...} }
    // Company alerts
    alerts: [],            // { timestamp, agent, priority, message, resolved }
    // Weekly goals
    weeklyGoals: [],
    // Metadata
    lastBriefing: null,
    founderId: process.env.FOUNDER_CHAT_ID || "",
  });
}

function saveCompanyMemory(data) {
  save("company_memory.json", data);
}

// ─── Pipeline helpers ─────────────────────────────────────────────────────────
function addProspect(mem, prospect) {
  const id = `prospect_${Date.now()}`;
  mem.pipeline.push({
    id,
    name: prospect.name,
    venue_type: prospect.venue_type || "unknown",
    market: prospect.market || "unknown",
    status: "identified",
    value: prospect.value || 0,
    contact: prospect.contact || "",
    lastContact: null,
    nextFollowUp: null,
    notes: prospect.notes || "",
    createdAt: new Date().toISOString(),
  });
  return id;
}

function updateProspect(mem, id, updates) {
  const idx = mem.pipeline.findIndex(p => p.id === id);
  if (idx !== -1) mem.pipeline[idx] = { ...mem.pipeline[idx], ...updates, updatedAt: new Date().toISOString() };
}

// ─── Alert helpers ────────────────────────────────────────────────────────────
function addAlert(mem, agent, priority, message) {
  mem.alerts.push({
    id: `alert_${Date.now()}`,
    timestamp: new Date().toISOString(),
    agent,
    priority, // red | yellow | green
    message,
    resolved: false,
  });
}

function getUnresolvedAlerts(mem) {
  return mem.alerts.filter(a => !a.resolved);
}

// ─── Open items ───────────────────────────────────────────────────────────────
function addOpenItem(mem, agent, priority, description, deadline = null) {
  mem.openItems.push({
    id: `item_${Date.now()}`,
    agent,
    priority,
    description,
    deadline,
    status: "open",
    createdAt: new Date().toISOString(),
  });
}

function resolveItem(mem, id) {
  const item = mem.openItems.find(i => i.id === id);
  if (item) item.status = "resolved";
}

// ─── Decision log ─────────────────────────────────────────────────────────────
function logDecision(mem, decision, madeBy, context) {
  mem.decisions.push({
    date: new Date().toISOString(),
    decision,
    madeBy,
    context,
  });
}

module.exports = {
  getCompanyMemory, saveCompanyMemory,
  addProspect, updateProspect,
  addAlert, getUnresolvedAlerts,
  addOpenItem, resolveItem,
  logDecision,
};
