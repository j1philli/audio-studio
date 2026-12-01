import {expect, test} from 'bun:test';
import {serviceBase} from '../service-url';
import {unreachable} from '../app-service';

test('a service address works typed the way people type it', () => {
  expect(serviceBase('audio.j1philli.gg')).toBe('https://audio.j1philli.gg');
  expect(serviceBase('  audio.j1philli.gg/  ')).toBe('https://audio.j1philli.gg');
  expect(serviceBase('HTTPS://audio.j1philli.gg')).toBe('https://audio.j1philli.gg');
  expect(serviceBase('https://audio.j1philli.gg')).toBe('https://audio.j1philli.gg');
  expect(serviceBase('localhost:4318')).toBe('http://localhost:4318');
  expect(serviceBase('127.0.0.1:4318')).toBe('http://127.0.0.1:4318');
  expect(serviceBase('http://192.168.1.4:4318')).toBe('http://192.168.1.4:4318');
  expect(serviceBase('')).toBe('');
});

test('only an empty or unusable address is refused as one', () => {
  const offline = new TypeError('The Internet connection appears to be offline.');
  expect(unreachable('audio.j1philli.gg', offline)).toStartWith('Couldn’t reach audio.j1philli.gg.');
  expect(unreachable('', offline)).toBe('Enter your service’s address, like audio.example.com.');
  expect(unreachable('ftp://files.example.com', offline)).toStartWith('ftp://files.example.com isn’t a web address.');
});
