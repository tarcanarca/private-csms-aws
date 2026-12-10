# Vendored OCPP 2.0.1 JSON schemas

Draft-06 JSON Schemas for the Open Charge Alliance OCPP 2.0.1 JSON binding (files are marked "OCPP 2.0.1 FINAL").

Do not edit by hand. Retrieved 2026-12-04 from the schema set republished at
https://raw.githubusercontent.com/mobilityhouse/ocpp/master/ocpp/v201/schemas/ (a copy of the OCA files).
Authoritative source: the OCA download https://openchargealliance.org/download-ocpp/ (OCPP 2.0.1 Part 3, requires the signed OCA package).

TODO before production: diff these files against the OCA package.
The four Request{Start,Stop}Transaction files (Phase 4, outbound) were retrieved from the same source on 2026-12-07.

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

| RequestStartTransactionRequest.json | 5cc3ba877ca78a98c22b31dbdfd1e83883533960a92fef16b7def0ae0bb0bde1 |
| RequestStartTransactionResponse.json | f960372d52127a6f4873e9d43f12ed6a5d09c4c6f176af6ca9ebd9b374251e5e |
| RequestStopTransactionRequest.json | a46d8edd43494273bb2ab3db15709afc09bc45f317576eaef66e8a34182432bf |
| RequestStopTransactionResponse.json | 3990f1ea7a91498a82e88a3ad4bda622d5c5e5e480c49ac2cf114f666ffad39b |
| GetVariablesRequest.json | 56a846c519d63050c2f26784cb2cb72f71faf3bf0361b03767df1466059fbe43 |
| GetVariablesResponse.json | fc8b53526a83b896b67d1ba93056527a0ef96dd7c900acc39f830c03019d8612 |
| ReserveNowRequest.json | 965aad52b43b573ee118508f4436e8724c1ae47d5fc7c8c792d0cb15561bb0bb |
| ReserveNowResponse.json | 288f730a33afddf1b869c05dfc293561c2564c617c369bd6d6ab15696067d5b4 |
| CancelReservationRequest.json | fa6400ce97db842ff058329c3392bed3fc965019067d45bee328fc11fce395c7 |
| CancelReservationResponse.json | 67be75f9d3d5d55e45365e2bdea870678311fca2d4ed6a9b89d8b248af9eab81 |
The ReserveNow and CancelReservation files (Phase 5, outbound) were retrieved from the same source on 2026-12-10. Method check: the same download of `HeartbeatRequest.json` reproduces the recorded hash above.
The GetVariables files (Phase 5, outbound capability probe) were retrieved from the same source on 2026-12-08. Method check: the same download of `HeartbeatRequest.json` reproduces the recorded hash above.
`tests/protocol/schema-provenance.test.ts` fails if a hash changes.
