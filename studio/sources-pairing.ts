// Device pairing: this device's pairing, codes for another device, the paired-devices list.
// Part of the data module composed in app.ts; the requests are pairing.ts's.
import type {Sources} from './app.contract.d.ts';
import {createPairingCode, pairedDevices, pairingState, redeemPairing, revokePairedDevice} from './pairing';
export const pairingSources = {
  pairingState: async ([endpoint], store) => pairingState(endpoint, store),
  redeemPairing: async ([endpoint, code, deviceName], store) => redeemPairing(endpoint, code, deviceName, store),
  createPairingCode: async ([endpoint, now], store) => createPairingCode(endpoint, now, store),
  pairedDevices: async ([endpoint], store) => pairedDevices(endpoint, store),
  revokePairedDevice: async ([endpoint, id, current], store) => revokePairedDevice(endpoint, id, current, store),
} satisfies Partial<Sources>;
