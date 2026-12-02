# Secrets and credential management

Inventory of every secret the system touches, where it lives, and what protects it.
Anything not listed here must not exist.

| Secret | Where it lives | Protection | Lifetime / rotation |
|---|---|---|---|
| Staff passwords | `app_user.password_hash` / `password_salt` | scrypt (N=16384, r=8, p=1), 16-byte per-user salt, 64-byte digest | rotated by the user; admin reset forces a change at next sign-in |
| Session tokens | cookie `vh_session` (client) / `auth_session.token_hash` (server) | 256-bit random, stored only as SHA-256; `HttpOnly`, `SameSite=Lax`, `Secure` in production | 8 h absolute; revoked on logout, password change, admin reset |
| CSRF token | cookie `vh_csrf` (readable by our JS) | random 192-bit, compared in constant time against the `x-csrf-token` header | reissued at every sign-in and on `/api/auth/me` |
| TOTP secret | `app_user.totp_secret` | stored as base32 in the database (it must be readable to verify codes); never sent after enrolment except the one-time `otpauth://` URI | user can disable with password; cleared by admin reset |
| Recovery codes | `mfa_recovery_code.code_hash` | SHA-256 digests only; single use; shown once at enrolment | 10 per enrolment; re-enrolment replaces all |
| MFA challenge tokens | cookie-free; returned in the login response / `mfa_challenge.token_hash` | 256-bit random, hashed at rest, 5 min, 5 attempts, single use | consumed on success; burned after 5 failures |
| AI provider API keys | vault file `%APPDATA%\VH\keys.vault` | AES-256-GCM per entry, scrypt-derived key, atomic 0600 writes; never in the DB, logs, errors or request bodies | add/remove with `vh key set/rm`; the DB never holds them |
| Vault passphrase | `VH_KEY_PASSPHRASE` in production; a sidecar file (`keys.vault.passphrase`) only in development | production **refuses to start** without the env var | operator-defined |
| Demo account passwords | `data/dev-credentials.txt` | generated per database, ACL-checked by `test/security-test.mjs`, development only | regenerated whenever the dev DB is recreated |
| BitLocker/LUKS key | OS volume encryption | outside the application | OS policy |

## Rules the code enforces

1. **No secret is accepted as a command-line argument.** `scripts/create-user.mjs` generates or
   reads from stdin; `vh key set` prompts with echo disabled.
2. **No secret is written to a log or an error.** Provider keys are scrubbed from any text that
   leaves the process (`redactSecrets`), and errors carry a provider id, never the key.
3. **No secret is stored in the database except where verification requires it** (password
   hashes, TOTP secret, token digests). Provider keys live only in the vault.
4. **An administrative reset clears MFA and every session** so a lost authenticator is
   recoverable, and so a reset cannot be used to bypass a second factor.
5. **Production refuses unsafe configuration**: missing `VH_KEY_PASSPHRASE`, `VH_COOKIE_SECURE=0`,
   `VH_DEV` set, or a database volume whose encryption cannot be proven
   (`VH_ALLOW_UNENCRYPTED_DISK=1` is the only override, and it is logged as `policy: override`).

## Verified by

* `test/security-test.mjs` — secret-pattern scan of the tree (65 files, 0 hits outside fixtures),
  detector self-test, ACL check on `data/`, production config gates.
* `test/auth-test.mjs` — "the database holds no plaintext password", "session token is never
  stored in plaintext".
* `test/mfa-test.mjs` — recovery codes are single-use; MFA cleared by reset; replay refused.
* `ai/test/self-test.mjs` — vault ciphertext contains no plaintext key; keys never in request
  bodies; redaction.

## Operational notes

* The vault's dev fallback (a passphrase file next to the vault) is obfuscation, not secrecy, and
  `vh status` says so. Production cannot use it.
* Rotating the vault passphrase requires re-entering provider keys; there is no re-wrap tool yet.
  That is a real gap and is listed in `docs/PRODUCTION.md`.
* Recovery codes are the only self-service path around a lost authenticator; an administrator
  reset is the fallback. Both are audited (`auth.mfa_recovery_used`, `auth.password_reset`).
