-- WC8 (#32): what could name a person never reaches the central logs. The api already writes no personal data in its lines (S7, #161);
-- this is the second lock, for its mistakes and for the programs we did not write (PostgreSQL, Caddy and its WAF, Next).
-- It cannot recognise a name in a sentence: the smoke job looks for the real ones (smoke/log-scan.sh). Tested by test/monitoring.test.sh.

-- A telephone: +216 / 00216 / 216 or nothing, then 8 digits from 2 to 9, together or in groups; or any +country number. Not inside a longer
-- word or number: a trace id, a date or a duration stays.
-- A hyphen joins the parts of a date and of a trace id, so it counts as part of the word, except in 20-123-456 and after a +.
local SEP = "[ .]?"
local EIGHT = "[2-9]%d" .. (SEP .. "%d"):rep(6)
local FROM, TO = "%f[%w%-]", "%f[^%w%-]"
local PHONES = {
  "%%2[Bb]216" .. EIGHT, -- in an address
  FROM .. "00216" .. SEP .. EIGHT .. TO,
  FROM .. "216" .. SEP .. EIGHT .. TO,
  FROM .. EIGHT .. TO,
  FROM .. "[2-9]%d%-%d%d%d%-%d%d%d" .. TO,
}

local function clean(s)
  s = s:gsub("\27%[[%d;]*m", "") -- colours
  -- What follows the `?` of an address can hold a search, a name, a token: the path is enough. Up to a space or a quote; the backslash
  -- that escapes that quote in a JSON line stays.
  s = s:gsub('%?([^%s"]+)', function(q) return "?[removed]" .. q:match("\\*$") end)
  s = s:gsub("[^%s\"'<>,;:=()%[%]{}\\]+@[%w-]+%.[%w.-]+", "[email]")
  -- After a +, whatever the country: 8 digits or more.
  s = s:gsub("%+%d[%d .-]+%d", function(n) return select(2, n:gsub("%d", "")) >= 8 and "[phone]" or nil end)
  for _, p in ipairs(PHONES) do s = s:gsub(p, "[phone]") end
  -- An address on the internet is a person's too: the last part goes, the network stays for an investigation.
  s = s:gsub("%f[%w](%d%d?%d?%.%d%d?%d?%.%d%d?%d?)%.%d%d?%d?%f[^%w]", "%1.x")
  s = s:gsub('("[%w_]*ip"%s*:%s*")%x*:[%x:.]*"', '%1[ipv6]"')
  return s
end

-- The WAF quotes what the visitor typed: [data \"Matched Data: ... found within ARGS:name: ...\"], the same text in its plain lines and in
-- its audit lines. The rule, its message and the path stay; the quote goes. Up to `[severity`, which always follows, because the quoted
-- text can hold a bracket itself.
local function waf(s)
  return (s:gsub('%[data \\".-\\"%] %[severity', "[data removed] [severity"))
end

local function level(s)
  if s:find('"level"%s*:%s*"error"') or s:find("%f[%u]ERROR%f[^%u]") or s:find("%f[%u]FATAL%f[^%u]") or s:find("%f[%u]PANIC%f[^%u]") then return "error" end
  if s:find('"level"%s*:%s*"warn') or s:find("%f[%u]WARN%u*%f[^%u]") then return "warn" end
  return "info"
end

-- Lines that say nothing and would be nine out of ten: what the WAF writes some twenty times per visit, whatever the visit, and the
-- health checks that went well (Docker's, every 5 seconds, on Caddy, PgBouncer and the api).
local NOISE = {
  "key not found in collection",
  '"logger":"admin.api","msg":"received request","method":"GET","host":"127.0.0.1:2019","uri":"/config/"',
  "(nodb)/",
  '"route":"/v1/health","status":200',
}

function redact(_, ts, record)
  local s = tostring(record["log"] or "")
  for _, n in ipairs(NOISE) do
    if s:find(n, 1, true) then return -1, ts, record end
  end
  if s:find("[data ", 1, true) then s = waf(s) end
  return 1, ts, { service = record["service"] or "unknown", level = level(s), log = clean(s) }
end
