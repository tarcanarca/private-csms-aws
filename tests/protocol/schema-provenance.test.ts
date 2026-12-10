import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const SETS: Array<{ name: string; dir: URL; expected: Record<string, string> }> = [
  {
    name: 'OCPP 1.6',
    dir: new URL('../../packages/ocpp-1.6/src/schemas/', import.meta.url),
    expected: {
      'StatusNotification.json': '9db6aefd3af685d52cf26626c99b61909cad10cff233e4b1e0fd71b3ba0a989d',
      'StatusNotificationResponse.json': 'e0def785787a562c4b33aa81f7f213bcf4146ab74fec40e14143d326db49afcd',
      'MeterValues.json': 'dc1d80817911a4de2e34d35692447dc13da7ebd4d900472d2438ff7c568b243e',
      'MeterValuesResponse.json': '1da13dc43ea5cc888a6a656d942044367b204942acd4f2068a160f037ecb8f0f',
      'StopTransaction.json': '9473743d54e33d222a4d3dd5042f3c39034ae1d8939fa0fd9aa38d0a561b557f',
      'StopTransactionResponse.json': '8cad55b0c51cb044923fee88959698acd1bb68c656d774f48bf578b8379cc0f9',
      'StartTransaction.json': 'd0adc9572cbe968ae3d689f4bf4ef0e27e3097a85a6941875283b27e78836ff5',
      'StartTransactionResponse.json': '9330ff054409c0ea8cc9bca1cd40e3b3352e0d8b7f996d765f26fab6d0129540',
      'Authorize.json': '9532ae6d6f663381e9edbe0291851811b58b7752fb5eabd92de91469d653e954',
      'AuthorizeResponse.json': 'd47d67a448b523188ed4122395bffe74b5041a16d378575e1b0e920e96674b6a',
      'BootNotification.json': '57cedc8c00715439587b6ae71efc4ddc9904048c83d152e7f0f1f60283bc525b',
      'BootNotificationResponse.json': 'abafc062cce4f3d2bad0c7c92ca72c13d69d8f0a7c7f549634848b8cc21d46f9',
      'Heartbeat.json': '83c5b67c13328fcafe90d3ca024e50f82d035f6ef481d917074cce728dfe459f',
      'HeartbeatResponse.json': 'f4df4789381766869c110245854bc47173973684352ed67382ffc9ded018bc21',
      'RemoteStartTransaction.json': '57ba45cf2e91c333e22f6a7d79beeb70dde362e02da130636fbbefc95c7bea3b',
      'RemoteStartTransactionResponse.json': '63aefad83ae23a9044e087692463efacc5f8086fe25f5e824417c9ea6bbb54e0',
      'RemoteStopTransaction.json': 'd16df879894d00e4478eb6037eb4f1caf0a9d9edebefa7aff6160d88352aefdc',
      'RemoteStopTransactionResponse.json': 'a846b40b409bc6901d75afeccac0f79f0f7bb73a2a868c13a45db5a73ad0b22f',
      'GetConfiguration.json': 'c1a593916a0531c1b2443d037cb194207399e6bdf10dc44b323b2f8d011ff858',
      'ReserveNow.json': 'aa7c353475e9673b495855dd7a71b9a64df23352f4aeb8668e948d50f68cb6c4',
      'ReserveNowResponse.json': 'f78491c0ecb54f83cd69d8f4172ef5828831e3761af243168123440879658349',
      'CancelReservation.json': '09ba79e60521fe82fb15233be1bac9f80bd9c560be66a985032d32da367c4663',
      'CancelReservationResponse.json': '8462da803e814bf588516ffd253fbffad731aea9c37cd9f7d6860ffe6a1a21c3',
      'GetConfigurationResponse.json': '841369d8d0b2bef38c505bf11e83fbf9a6466030dd95643536a3c733431c37a7',
    },
  },
  {
    name: 'OCPP 2.0.1',
    dir: new URL('../../packages/ocpp-2.0.1/src/schemas/', import.meta.url),
    expected: {
      'AuthorizeRequest.json': 'ce9903aabec78e8a9dbff167bfd1c46e4dcbfbc37144368f6a0c7f7de8039ecc',
      'AuthorizeResponse.json': '814212ba75a48e82a3266bf4b0a8761e38d02e3175eb18201eb8c3232aeb5b29',
      'BootNotificationRequest.json': 'c824d815ca3e3069f47753469465d57664c3bb9594895b3b07947e33d08b509f',
      'BootNotificationResponse.json': 'e88adcf8e67c704b6dafd17cca3a268dd5928c2990a4b607009e1dee2553c11e',
      'HeartbeatRequest.json': 'd3a498d7e9327e4b1e015e8f5380baaafa1edf29f3da13e8a5d3b29516bfa530',
      'HeartbeatResponse.json': '1b4e4379d6589dcb845e9864be99fcda8368467f476f15cbdf99cca37b53f79e',
      'MeterValuesRequest.json': 'da5a5b173ac5970549521f0398b4503d267d9f381ecda182f98324ebdf16b969',
      'MeterValuesResponse.json': 'd3a498d7e9327e4b1e015e8f5380baaafa1edf29f3da13e8a5d3b29516bfa530',
      'StatusNotificationRequest.json': '95258841ffa71fcb1abaf590af0372820e72b107c17bce9a5d332b732ac0cdbb',
      'StatusNotificationResponse.json': 'd3a498d7e9327e4b1e015e8f5380baaafa1edf29f3da13e8a5d3b29516bfa530',
      'TransactionEventRequest.json': '66c92348d527c00992fc4c1278bd245cb56fa4a09a7260fe58b821e29506ccb2',
      'TransactionEventResponse.json': 'ac3c1a93a866ba36a7649abce39749dd1b777d9ff9348c562f4f03d2ff71983f',
      'RequestStartTransactionRequest.json': '5cc3ba877ca78a98c22b31dbdfd1e83883533960a92fef16b7def0ae0bb0bde1',
      'RequestStartTransactionResponse.json': 'f960372d52127a6f4873e9d43f12ed6a5d09c4c6f176af6ca9ebd9b374251e5e',
      'RequestStopTransactionRequest.json': 'a46d8edd43494273bb2ab3db15709afc09bc45f317576eaef66e8a34182432bf',
      'RequestStopTransactionResponse.json': '3990f1ea7a91498a82e88a3ad4bda622d5c5e5e480c49ac2cf114f666ffad39b',
      'GetVariablesRequest.json': '56a846c519d63050c2f26784cb2cb72f71faf3bf0361b03767df1466059fbe43',
      'ReserveNowRequest.json': '965aad52b43b573ee118508f4436e8724c1ae47d5fc7c8c792d0cb15561bb0bb',
      'ReserveNowResponse.json': '288f730a33afddf1b869c05dfc293561c2564c617c369bd6d6ab15696067d5b4',
      'CancelReservationRequest.json': 'fa6400ce97db842ff058329c3392bed3fc965019067d45bee328fc11fce395c7',
      'CancelReservationResponse.json': '67be75f9d3d5d55e45365e2bdea870678311fca2d4ed6a9b89d8b248af9eab81',
      'GetVariablesResponse.json': 'fc8b53526a83b896b67d1ba93056527a0ef96dd7c900acc39f830c03019d8612',
    },
  },
];

describe.each(SETS)('vendored $name schemas', ({ dir, expected }) => {
  it.each(Object.entries(expected))('%s matches the recorded hash', (file, sha) => {
    const actual = createHash('sha256').update(readFileSync(new URL(file, dir))).digest('hex');
    expect(actual).toBe(sha);
  });
  it('SOURCES.md records every file with its hash', () => {
    const doc = readFileSync(new URL('SOURCES.md', dir), 'utf8');
    for (const [file, sha] of Object.entries(expected)) expect(doc).toContain(`| ${file} | ${sha} |`);
  });
});
