-- Test only: a line of redact.in marked <CADDY>, <API>... comes from that service. One Fluent Bit then reads them all, in order.
function mark(_, ts, record)
  local service, log = record["log"]:match("^<(%u+)>(.*)$")
  if not service then return 0, ts, record end
  return 1, ts, { service = service:lower(), log = log }
end
