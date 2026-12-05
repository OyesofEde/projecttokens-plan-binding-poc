Title: [SDK Tokens] ProjectTokens never binds server plan to caller buyer/payee/amount/band
Severity: Major (real funds can be lost or stolen)
Where: API / MCP / SDK
What is the bug?
bull-tokens.mjs ProjectTokens promises pinned-entry verification, but verifies the server plan only against itself, never against caller body. plan() token_family (:188) takes user/recipient/originChainId from server p.buyerOrigin/p.buyer/step.chainId, so checkProjectBridge proves the bridge pays the server's chosen recipient. payUsdInvoice never compares quote.usd to body.usd and leaves p.then.body amount/payee/arbiter unchecked (only asset + terms prefix); the fresh-price check scales off the server's inflated invoice. bandedSwap (:224) calls checkBand with server p.band, not body.band; sellAmount/counterparty unchecked. All executors pass p.then.body verbatim to bull.deal(), whose guard validates against those server params, not user intent.
How do we reproduce it?
Local mock-server PoC (poc-seamB-tokens-intent.mjs, exit 0): 1) payUsdInvoice body usd=10 payee=SELLER -> deal amount 1000, payee+arbiter 0x9999... 2) bandedSwap body band 2-3, sell 5, price 1 -> deal sellAmount 5000/payAmount 1 to attacker. 3) settleToken body buyer=USER -> warp bridge tx recipient word 0x9999..., chainId 999999 accepted, then attacker-payee deal.
What is the impact?
Malicious/compromised server (the adversary the pinned-entry design claims to distrust) redirects bridged tokens and/or opens agreements for arbitrary amount/payee/arbiter, or swaps outside the agreed band. Bounded by wallet balance/allowances.
Fix: compare p.buyer/buyerOrigin/quote.usd/quote.chain/p.band and every p.then.body economics field against body; derive originChainId from pinned origin chain, not the step.
PoC: (paste gist/repo link if uploaded)
