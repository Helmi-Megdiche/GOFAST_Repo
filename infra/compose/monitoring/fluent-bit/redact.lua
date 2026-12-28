-- WC8 (#32): what could name a person never reaches the central logs. The api already writes no personal data in its lines (S7, #161);
-- this is the second lock, for its mistakes and for the programs we did not write (PostgreSQL, Caddy and its WAF, Next).
-- A visitor chooses a part of these lines, up to 16 KB, and one Lua thread reads them all: every pattern here must take a time in line with
-- the length, never with its square.
-- It cannot recognise a name in a sentence: the smoke job looks for the real ones (smoke/log-scan.sh). Tested by test/monitoring.test.sh.

-- A telephone: +216 / 00216 / 216 or nothing, then 8 digits from 2 to 9, together or in groups; or any +country number. Not inside a longer
-- word or number: a trace id, a date or a duration stays.
-- A hyphen joins the parts of a date and of a trace id, so it counts as part of the word, except in the usual groups (20-123-456,
-- 20-12-34-56) and after a +.
local SEP = "[ .]?"
local EIGHT = "[2-9]%d" .. (SEP .. "%d"):rep(6)
local FROM, TO = "%f[%w%-]", "%f[^%w%-]"
local G, GO = "[ ./-] ?", "[ ./-]? ?"
local PHONES = { FROM .. EIGHT .. "%-" .. EIGHT .. TO }
for _, p in ipairs({ "00216", "216", "" }) do
  local one, group = p ~= "" and p .. SEP or "", p ~= "" and p .. GO or ""
  table.insert(PHONES, FROM .. one .. EIGHT .. TO)
  table.insert(PHONES, FROM .. group .. "[2-9]%d" .. G .. "%d%d%d" .. G .. "%d%d%d" .. TO)
  table.insert(PHONES, FROM .. group .. "[2-9]%d" .. (G .. "%d%d"):rep(3) .. TO)
  table.insert(PHONES, (p ~= "" and FROM .. group or "") .. "%([2-9]%d%)" .. GO .. "%d%d%d" .. GO .. "%d%d%d" .. TO)
end

-- The figures Caddy and the api write as numbers, never a telephone: a mark (byte 1, then a letter) keeps them from looking like one.
local FIGURES = { "duration", "size", "bytes", "bytes_read", "retry_in_ms", "ms", "pid" }

local function clean(s, is_error)
  s = s:gsub("\27%[[%d;]*m", "") -- colours
  -- What follows the `?` of an address can hold a search, a name, a token: the path is enough. Up to a space or a quote; the backslash
  -- that escapes that quote in a JSON line stays.
  s = s:gsub('%?([^%s"]+)', function(q)
    local n = #q
    while q:byte(n) == 92 do n = n - 1 end -- a search for "\\*$" would start again at each backslash
    return "?[removed]" .. q:sub(n + 1)
  end)
  -- The same signs written another way: escaped in an address, or in Arabic digits.
  s = s:gsub("%%2[Bb]", "+"):gsub("%%20", " "):gsub("%%40", "@")
  s = s:gsub("\217([\160-\169])", function(d) return string.char(d:byte() - 112) end) -- Arabic digits
  -- Word by word, so that a long word is read once. A domain has a part in letters: `drizzle-orm@0.45.4` is a program. In a line of the
  -- error tracker, `total@0abc.js` is a place in the code: no e-mail address ends like a file of a program.
  s = s:gsub("[^%s\"'<>,;:=()%[%]{}\\]+", function(w)
    if not w:find("@", 1, true) then return nil end
    return (w:gsub("^.+@([%w-]+%.[%w.-]+)", function(d) return d:find("%.%a%a") and not (is_error and d:find("%.[mc]?[jt]sx?$")) and "[email]" or nil end))
  end)
  -- An address on the internet is a person's too: the last part goes, the network stays for an investigation. Before the telephones, which
  -- would take its middle; but four pairs of digits are more often a telephone.
  s = s:gsub("%f[%w](%d%d?%d?%.%d%d?%d?%.%d%d?%d?)%.(%d%d?%d?)%f[^%w](%.?%d?)", function(net, last, more)
    return not more:find("%d") and not (net .. "." .. last):find("^[2-9]%d%.%d%d%.%d%d%.%d%d$") and net .. ".x" .. more or nil
  end)
  -- After a +, whatever the country: 8 digits or more.
  s = s:gsub("%+%d[%d ./()-]+%d", function(n) return select(2, n:gsub("%d", "")) >= 8 and "[phone]" or nil end)
  s = s:gsub("(\\[nrt])(%d)", "%1\2%2") -- a line end written in a JSON text sticks to the number
  for _, k in ipairs(FIGURES) do s = s:gsub('("' .. k .. '":)(%d)', "%1\1X%2") end
  for _, p in ipairs(PHONES) do s = s:gsub(p, "[phone]") end
  s = s:gsub("\1X", ""):gsub("\2", "")
  s = s:gsub('("[%w_]*ip"%s*:%s*")%x*:[%x:.]*"', '%1[ipv6]"')
  return s
end

-- The WAF quotes what the visitor typed: [data \"Matched Data: ... found within ARGS:name: ...\"], the same text in its plain lines and in
-- its audit lines. The rule, its message and the path stay; the quote goes. Up to `[severity`, which always follows, because the quoted
-- text can hold a bracket itself; a quote mark typed there has one more backslash. Two quotes have no such end, and take the rest of the line with them: the [data_match_1 \"...\"] of a
-- request that several rules refuse, and one whose end is in the next piece (Docker cuts a line at 16 KB).
local function waf(s)
  local out, from = "", 1
  while true do
    local a = s:find('[data \\"', from, true)
    local b = a and s:find('[^\\]\\"%] %[severity', a + 7)
    if not b then break end
    out, from = out .. s:sub(from, a - 1) .. "[data removed]", b + 4
  end
  s = out .. s:sub(from)
  s = s:gsub('%[data[%w_]* \\".*', "[data removed, line cut]")
  return (s:gsub("Matched Data:.*", "[data removed, line cut]"))
end

local function level(s)
  if s:find('"level"%s*:%s*"error"') or s:find("%f[%u]ERROR%f[^%u]") or s:find("%f[%u]FATAL%f[^%u]") or s:find("%f[%u]PANIC%f[^%u]") then return "error" end
  if s:find('"level"%s*:%s*"warn') or s:find("%f[%u]WARN%u*%f[^%u]") then return "warn" end
  return "info"
end

-- The error tracker (#32): each process writes its errors as one line that starts exactly like this (packages/domain/src/app-error.ts). Only
-- these programs write it: the same text from another one, or further in a line, is a line like any other.
local ERRORS = { api = true, ws = true, worker = true, web = true, backoffice = true }
local ERROR_START = '{"event":"app_error",'

-- Lines that say nothing and would be nine out of ten: what the WAF writes some twenty times per visit, whatever the visit, and the
-- health checks that went well (Docker's, every 5 seconds, on Caddy, PgBouncer and the api).
-- Each text counts only for the program that writes it, and with the quotes of its JSON, which a visitor's text cannot hold unescaped: nobody
-- hides a line by typing one of these.
local NOISE = {
  caddy = {
    '"msg":"key not found in collection',
    '"logger":"admin.api","msg":"received request","method":"GET","host":"127.0.0.1:2019","uri":"/config/"',
  },
  pgbouncer = { "(nodb)/" },
  api = { '"route":"/v1/health","status":200' },
}

function redact(_, ts, record)
  local s = tostring(record["log"] or "")
  for _, n in ipairs(NOISE[record["service"]] or {}) do
    if s:find(n, 1, true) then return -1, ts, record end
  end
  -- Caddy writes JSON only: a line that does not start like it is the rest of one cut at 16 KB, perhaps in the middle of a quote.
  if record["service"] == "caddy" and s:sub(1, 2) ~= '{"' then s = "[rest of a long line removed]" end
  if s:find("[data", 1, true) or s:find("Matched Data:", 1, true) then s = waf(s) end
  local is_error = ERRORS[record["service"]] and s:sub(1, #ERROR_START) == ERROR_START
  -- `kind` becomes a label in Loki (fluent-bit.yaml): the rule that tells of a new error reads these streams only.
  return 1, ts, { service = record["service"] or "unknown", level = level(s), log = clean(s, is_error), kind = is_error and "error" or nil }
end
