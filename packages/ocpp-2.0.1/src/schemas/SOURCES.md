# Vendored OCPP 2.0.1 JSON schemas

Draft-06 JSON Schemas for the Open Charge Alliance OCPP 2.0.1 JSON binding (files are marked "OCPP 2.0.1 FINAL").

Do not edit by hand. Retrieved 2026-12-04 from the schema set republished at
https://raw.githubusercontent.com/mobilityhouse/ocpp/master/ocpp/v201/schemas/ (a copy of the OCA files).
Authoritative source: the OCA download https://openchargealliance.org/download-ocpp/ (OCPP 2.0.1 Part 3, requires the signed OCA package).

TODO before production: diff these files against the OCA package.

| File | SHA-256 |
|---|---|
| AuthorizeRequest.json | ce9903aabec78e8a9dbff167bfd1c46e4dcbfbc37144368f6a0c7f7de8039ecc |
| AuthorizeResponse.json | 814212ba75a48e82a3266bf4b0a8761e38d02e3175eb18201eb8c3232aeb5b29 |
| BootNotificationRequest.json | c824d815ca3e3069f47753469465d57664c3bb9594895b3b07947e33d08b509f |
| BootNotificationResponse.json | e88adcf8e67c704b6dafd17cca3a268dd5928c2990a4b607009e1dee2553c11e |
| HeartbeatRequest.json | d3a498d7e9327e4b1e015e8f5380baaafa1edf29f3da13e8a5d3b29516bfa530 |
| HeartbeatResponse.json | 1b4e4379d6589dcb845e9864be99fcda8368467f476f15cbdf99cca37b53f79e |
| MeterValuesRequest.json | da5a5b173ac5970549521f0398b4503d267d9f381ecda182f98324ebdf16b969 |
| MeterValuesResponse.json | d3a498d7e9327e4b1e015e8f5380baaafa1edf29f3da13e8a5d3b29516bfa530 |
| StatusNotificationRequest.json | 95258841ffa71fcb1abaf590af0372820e72b107c17bce9a5d332b732ac0cdbb |
| StatusNotificationResponse.json | d3a498d7e9327e4b1e015e8f5380baaafa1edf29f3da13e8a5d3b29516bfa530 |
| TransactionEventRequest.json | 66c92348d527c00992fc4c1278bd245cb56fa4a09a7260fe58b821e29506ccb2 |
| TransactionEventResponse.json | ac3c1a93a866ba36a7649abce39749dd1b777d9ff9348c562f4f03d2ff71983f |

`tests/protocol/schema-provenance.test.ts` fails if a hash changes.
