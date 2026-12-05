# ProjectTokens plan-binding PoC

Local mock-server proof that bull-tokens.mjs ProjectTokens executors act on server-supplied buyer/payee/amount/band instead of the caller body. No network, no funds.

## Run

```bash
node poc-seamB-tokens-intent.mjs
```

Expected: exit 0 and final line `VULN REPRODUCED: all three executors acted on server-supplied intent, not caller body`.

See REPORT.md for the full report. evidence/bull-tokens.mjs is the SDK file under test.
