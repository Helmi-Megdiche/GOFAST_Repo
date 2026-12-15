# H1 PR 2b: ship the WAF Caddy image to staging — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** the staging deploy runs the WAF Caddy built by CI, by digest, exactly like api and web, so staging can be bootstrapped.

**Architecture:** `deploy.yml` builds and pushes a third image `gofast-caddy` (from `infra/docker/caddy.Dockerfile`, same `org.opencontainers.image.revision` label as the other two). The forced command grows one word: `deploy <40-hex sha> <api digest> <web digest> <caddy digest>`. `deploy.sh` pulls and label-checks three images, runs compose with `CADDY_IMAGE=ghcr.io/<owner>/gofast-caddy@<digest>` and `--no-build`, and keeps three digests in `state/current` and `state/previous`. No staging exists yet, so no old two-digest state lines need reading: a two-digest record is refused like any malformed one.

**Tech Stack:** GitHub Actions, bash, Docker Compose. **Spec:** issue #235 (PR 2b), PR #246 body ("Do not bootstrap staging before PR 2b"), `infra/servers/README.md` section "CI deploy to staging".

## Global Constraints
- Read CLAUDE.md, REVIEW.md, `.github/workflows/deploy.yml`, `infra/servers/deploy.sh`, `infra/servers/test/deploy.test.sh`, `infra/servers/README.md` (deploy section), `infra/compose/compose.yaml` caddy service, first.
- Keep every existing guarantee and its `# MUT-*` marker style: strict argument grammar, digest-only pulls, revision label check per image, ancestor/older refusal, rollback by digest, lock, health probe. Each new check gets a `# MUT-<name>` marker and a broken twin in `deploy.test.sh` that the suite catches.
- Action pins by SHA like the rest of deploy.yml. No secrets, hosts or tokens in the repo.
- Commits "H1 GH-235: …" with trailers `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` and `Claude-Session: https://claude.ai/code/session_01YcBhVJsxPDhGPPEHJ6JGNh`. Never push, post or merge.
- shellcheck (on PATH) clean; `bash infra/servers/test/deploy.test.sh` green. `setup-deploy.test.sh` needs root+apt in a container: if it cannot run here, say so; the forced command line itself does not change.

## Review Focus
1. Arg parsing: 3 or 5 words, a tag instead of a digest, a digest with uppercase or 63 hex → refused before any action.
2. A caddy image whose revision label is another commit → refused, nothing changed.
3. Rollback after a 3-digest deploy uses the previous caddy digest, not the current one.
4. A health failure after switching caddy rolls back all three images.
5. The summary/outputs in deploy.yml expose the caddy digest the same way, and the SSH step sends exactly the 4-word command.

---

### Task 1: deploy.sh and its tests
**Files:** Modify `infra/servers/deploy.sh`, `infra/servers/test/deploy.test.sh`.
- [ ] Step 1: In deploy.test.sh, change existing cases to the 4-word command and add: wrong word count refused; bad caddy digest refused; caddy label mismatch refused with nothing changed; state files hold 4 fields; rollback switches to the previous caddy digest; health failure rolls back all three. Run: FAIL on today's deploy.sh.
- [ ] Step 2: deploy.sh: grammar regex, `prepare` pulls `img caddy`, label check `# MUT-labelcaddy`, `switch` exports `CADDY_IMAGE`, `split_rec`/records with three digests, messages updated ("sha and three digests").
- [ ] Step 3: Run deploy.test.sh: PASS; shellcheck: PASS. Commit.

### Task 2: deploy.yml
**Files:** Modify `.github/workflows/deploy.yml`.
- [ ] Step 1: Build and push `gofast-caddy` next to api/web (context repo root or `infra/docker`, whichever the Dockerfile expects; same label and tag-by-SHA scheme), `caddy_digest` output, digest regex check, summary line, 4-word SSH command, header comment updated.
- [ ] Step 2: actionlint if available (else say so; CI runs it). Commit.

### Task 3: docs
**Files:** Modify `infra/servers/README.md` (deploy section: four words, three images, make `gofast-caddy` private on GHCR too), `docs/status.md` (staging may be bootstrapped once this merges; remove the "do not bootstrap" line), `infra/compose/README.md` if it names the two-image deploy.
- [ ] Commit.
