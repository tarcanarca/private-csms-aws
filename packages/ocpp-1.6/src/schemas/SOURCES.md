# Vendored OCPP 1.6 JSON schemas

Draft-04 JSON Schemas for the Open Charge Alliance OCPP 1.6 (Edition 2) JSON binding.
Do not edit by hand. Retrieved 2026-11-19 from the schema set republished at
https://raw.githubusercontent.com/mobilityhouse/ocpp/master/ocpp/v16/schemas/ (a copy of the OCA files).
Cross-reference: https://ocpp-spec.org/schemas/v1.6/ ; authoritative source: the OCA download
https://openchargealliance.org/download-ocpp/ (requires the signed OCA package).

TODO before production: diff these files against the OCA package. Files added in Phase 2 were retrieved 2026-12-02 from the same source. The four Remote{Start,Stop}Transaction files (Phase 4, outbound) were retrieved from the same source on 2026-12-07.

| File | SHA-256 |
|---|---|
| Authorize.json | 9532ae6d6f663381e9edbe0291851811b58b7752fb5eabd92de91469d653e954 |
| AuthorizeResponse.json | d47d67a448b523188ed4122395bffe74b5041a16d378575e1b0e920e96674b6a |
| StartTransaction.json | d0adc9572cbe968ae3d689f4bf4ef0e27e3097a85a6941875283b27e78836ff5 |
| StartTransactionResponse.json | 9330ff054409c0ea8cc9bca1cd40e3b3352e0d8b7f996d765f26fab6d0129540 |
| StatusNotification.json | 9db6aefd3af685d52cf26626c99b61909cad10cff233e4b1e0fd71b3ba0a989d |
| StatusNotificationResponse.json | e0def785787a562c4b33aa81f7f213bcf4146ab74fec40e14143d326db49afcd |
| MeterValues.json | dc1d80817911a4de2e34d35692447dc13da7ebd4d900472d2438ff7c568b243e |
| MeterValuesResponse.json | 1da13dc43ea5cc888a6a656d942044367b204942acd4f2068a160f037ecb8f0f |
| StopTransaction.json | 9473743d54e33d222a4d3dd5042f3c39034ae1d8939fa0fd9aa38d0a561b557f |
| StopTransactionResponse.json | 8cad55b0c51cb044923fee88959698acd1bb68c656d774f48bf578b8379cc0f9 |
| BootNotification.json | 57cedc8c00715439587b6ae71efc4ddc9904048c83d152e7f0f1f60283bc525b |
| BootNotificationResponse.json | abafc062cce4f3d2bad0c7c92ca72c13d69d8f0a7c7f549634848b8cc21d46f9 |
| Heartbeat.json | 83c5b67c13328fcafe90d3ca024e50f82d035f6ef481d917074cce728dfe459f |
| HeartbeatResponse.json | f4df4789381766869c110245854bc47173973684352ed67382ffc9ded018bc21 |

| RemoteStartTransaction.json | 57ba45cf2e91c333e22f6a7d79beeb70dde362e02da130636fbbefc95c7bea3b |
| RemoteStartTransactionResponse.json | 63aefad83ae23a9044e087692463efacc5f8086fe25f5e824417c9ea6bbb54e0 |
| RemoteStopTransaction.json | d16df879894d00e4478eb6037eb4f1caf0a9d9edebefa7aff6160d88352aefdc |
| RemoteStopTransactionResponse.json | a846b40b409bc6901d75afeccac0f79f0f7bb73a2a868c13a45db5a73ad0b22f |
| GetConfiguration.json | c1a593916a0531c1b2443d037cb194207399e6bdf10dc44b323b2f8d011ff858 |
| GetConfigurationResponse.json | 841369d8d0b2bef38c505bf11e83fbf9a6466030dd95643536a3c733431c37a7 |
| ReserveNow.json | aa7c353475e9673b495855dd7a71b9a64df23352f4aeb8668e948d50f68cb6c4 |
| ReserveNowResponse.json | f78491c0ecb54f83cd69d8f4172ef5828831e3761af243168123440879658349 |
| CancelReservation.json | 09ba79e60521fe82fb15233be1bac9f80bd9c560be66a985032d32da367c4663 |
| CancelReservationResponse.json | 8462da803e814bf588516ffd253fbffad731aea9c37cd9f7d6860ffe6a1a21c3 |
The ReserveNow and CancelReservation files (Phase 5, outbound) were retrieved from the same source on 2026-12-10. Method check: the same download of `Heartbeat.json` reproduces the recorded hash above.
The GetConfiguration files (Phase 5, outbound capability probe) were retrieved from the same source on 2026-12-08. Method check: the same download of `Heartbeat.json` reproduces the recorded hash above.
`tests/protocol/schema-provenance.test.ts` fails if a hash changes.
