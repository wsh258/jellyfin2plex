# Stage 6: admin page

**Read:** hand over of 2b, 5. `src/admin/token.ts`, `src/admin/ui.ts` lines 1-102 and 487-659. Tests:
`tests/core.test.ts` lines 933-1003, 2770-2787; `tests/security.test.ts` lines 522-606.

**Write:** `internal/admin/` (static files with `embed`), wiring.

**Do:** only status, PIN-login claim and unclaim. Separate port, never on the Plex port. Keep the admin
token, constant-time compare, guess rate limit, Origin and content-type checks, security headers and
no inline script. Port 0 disables it.

Redact errors from `Claim` and `StartPINLogin` before showing them (R2).

The ASS mode comes only from `ASS_SUBTITLE_MODE`: there is no stored or page setting (PLAN.md), whatever
an earlier hand over says.

**Done when:** `./dev.sh test` passes.

## Hand over

_Not started._
