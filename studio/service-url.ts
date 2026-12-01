/**
 * A service address as every request and cache key uses it: no surrounding whitespace or trailing slashes,
 * and a scheme. A bare host ("audio.example.com") is taken as https://, as browsers do; one on this machine
 * (localhost, 127.x, [::1]) as http://.
 */
export const serviceBase = (endpoint: string) => {
  const address = endpoint.trim().replace(/\/+$/, '');
  if (address === '') return '';
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(address);
  if (scheme) return scheme[1].toLowerCase() + address.slice(scheme[1].length);
  const host = address.replace(/^\/+/, '');
  return (/^(localhost|127\.\d+\.\d+\.\d+|\[::1\])(:\d+)?(\/|$)/i.test(host) ? 'http://' : 'https://') + host;
};
