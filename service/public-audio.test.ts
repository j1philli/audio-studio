import {test, expect} from 'bun:test';
import {publicAddress, publicAudioTarget} from './public-audio';
test('audio downloads refuse local, reserved, mapped and mixed DNS answers', async () => {
  for (const address of [
    '127.0.0.1',
    '10.0.0.1',
    '192.168.1.88',
    '169.254.169.254',
    '172.18.0.1',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '198.18.0.1',
    '::1',
    '::ffff:127.0.0.1',
    'fe80::1',
    'fc00::1',
    '2001:db8::1',
    '2001::1',
    '2001:0000:1234::1',
    '2002:7f00:1::1',
    '3fff::1',
  ])
    expect(publicAddress(address)).toBe(false);
  expect(publicAddress('1.1.1.1')).toBe(true);
  expect(publicAddress('2606:4700:4700::1111')).toBe(true);
  for (const url of [
    'http://source.example/file',
    'https://localhost/file',
    'https://192.168.1.88/file',
    'https://source.example:8443/file',
    'https://user:pass@source.example/file',
  ])
    await expect(publicAudioTarget(url)).rejects.toThrow('public HTTPS');
  await expect(
    publicAudioTarget(
      'https://audio.example/file',
      async () =>
        [
          {address: '1.1.1.1', family: 4},
          {address: '192.168.1.88', family: 4},
        ] as any,
    ),
  ).rejects.toThrow('public addresses');
  const target = await publicAudioTarget(
    'https://audio.example/file',
    async () => [{address: '1.1.1.1', family: 4}] as any,
  );
  expect(target.address.address).toBe('1.1.1.1');
});
