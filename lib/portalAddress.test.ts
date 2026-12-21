/** Where employees sign in to the portal (lib/portalAddress.ts), gap audit F29-05. */
import { describe, expect, it } from 'vitest';
import { portalAddresses } from './portalAddress';

describe('employee portal sign-in address', () => {
  it('uses the hosting addresses when multi-user hosting is on', () => {
    expect(
      portalAddresses('http://127.0.0.1:3123', { hosting: true, urls: ['https://books.tail1234.ts.net:8443/', 'http://192.168.1.20:8080'] }),
    ).toEqual({
      addresses: ['https://books.tail1234.ts.net:8443/portal/login', 'http://192.168.1.20:8080/portal/login'],
      reach: 'network',
    });
  });

  it('says only this computer can open it when the app is not hosted', () => {
    expect(portalAddresses('http://127.0.0.1:3123', { hosting: false, urls: [] })).toEqual({
      addresses: ['http://127.0.0.1:3123/portal/login'],
      reach: 'this-computer',
    });
    expect(portalAddresses('http://localhost:3000', null).reach).toBe('this-computer');
  });

  it("uses the page's own address when it is already on the network", () => {
    expect(portalAddresses('https://books.tail1234.ts.net:8443', { hosting: false, remoteHost: 'books.tail1234.ts.net:8443' })).toEqual({
      addresses: ['https://books.tail1234.ts.net:8443/portal/login'],
      reach: 'network',
    });
    expect(portalAddresses('http://192.168.1.20:8080', null)).toEqual({
      addresses: ['http://192.168.1.20:8080/portal/login'],
      reach: 'network',
    });
  });
});
