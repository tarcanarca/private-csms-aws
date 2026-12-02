# Vendored OCPP 1.6 JSON schemas

Draft-04 JSON Schemas for the Open Charge Alliance OCPP 1.6 (Edition 2) JSON binding.
Do not edit by hand. Retrieved 2026-11-19 from the schema set republished at
https://raw.githubusercontent.com/mobilityhouse/ocpp/master/ocpp/v16/schemas/ (a copy of the OCA files).
Cross-reference: https://ocpp-spec.org/schemas/v1.6/ ; authoritative source: the OCA download
https://openchargealliance.org/download-ocpp/ (requires the signed OCA package).

TODO before production: diff these files against the OCA package. Files added in Phase 2 were retrieved 2026-12-02 from the same source.

| File | SHA-256 |
|---|---|
| Authorize.json | 9532ae6d6f663381e9edbe0291851811b58b7752fb5eabd92de91469d653e954 |
| AuthorizeResponse.json | d47d67a448b523188ed4122395bffe74b5041a16d378575e1b0e920e96674b6a |
| StartTransaction.json | d0adc9572cbe968ae3d689f4bf4ef0e27e3097a85a6941875283b27e78836ff5 |
| StartTransactionResponse.json | 9330ff054409c0ea8cc9bca1cd40e3b3352e0d8b7f996d765f26fab6d0129540 |
| BootNotification.json | 57cedc8c00715439587b6ae71efc4ddc9904048c83d152e7f0f1f60283bc525b |
| BootNotificationResponse.json | abafc062cce4f3d2bad0c7c92ca72c13d69d8f0a7c7f549634848b8cc21d46f9 |
| Heartbeat.json | 83c5b67c13328fcafe90d3ca024e50f82d035f6ef481d917074cce728dfe459f |
| HeartbeatResponse.json | f4df4789381766869c110245854bc47173973684352ed67382ffc9ded018bc21 |

`tests/protocol/schema-provenance.test.ts` fails if a hash changes.
