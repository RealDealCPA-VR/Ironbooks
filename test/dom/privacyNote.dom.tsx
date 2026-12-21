// Gap audit F58-04 (the vetux brief's "Privacy up front"): the privacy line was only on the
// Privacy & Network page, which nobody sees before a company is set up. The new company setup
// (the Admin step), the sign-in box and the setup interview's Welcome step now say where the
// books and the AI run, and where to read more.
import * as React from 'react';
import SignupPage from '@/app/signup/page';
import LoginPage from '@/app/login/page';
import OnboardingPage from '@/app/onboarding/page';
import PrivacyNote, { PRIVACY_FIRST_LINE } from '@/components/PrivacyNote';
import { Toaster } from '@/components/ui';
import { $, check, domTest, mount, reply, runDomTests, settle, stubFetch, textOf, until } from './kit';

const said = (scope: Element | null) => textOf(scope);

domTest('New company setup: the privacy line is there before anyone is signed in', async () => {
  stubFetch({
    'GET /api/company-file/info': { companyName: 'Acme Plumbing', fileName: 'Acme Plumbing.ironbooks', location: 'C:\\Books', hasUsers: false, singleFile: true },
    'GET /api/auth/password-policy': { minLength: 8 },
  });
  await mount(
    <>
      <Toaster />
      <SignupPage />
    </>,
  );
  await until(() => textOf().includes('Set up the Admin for this company file'), 'the setup screen');
  const note = await until(() => $('[data-privacy-note]'), 'the privacy line');
  check(said(note).includes(PRIVACY_FIRST_LINE), `the privacy line in full (got "${said(note)}")`);
  // Nobody is signed in yet, so the page that cannot open is not linked; it says where it is.
  check(!note.querySelector('a'), 'no link to a page that cannot open before sign-in');
  check(said(note).includes('Privacy & Network lists everything that could ever leave this computer'), 'where to read more');
});

domTest('Signed in: the privacy line links to Privacy & Network', async () => {
  await mount(<PrivacyNote signedIn />);
  const note = await until(() => $('[data-privacy-note]'), 'the privacy line');
  check(said(note).startsWith(PRIVACY_FIRST_LINE), 'the same words');
  const link = note.querySelector('a');
  check(link && link.getAttribute('href') === '/privacy' && said(link) === 'Learn more', `Learn more opens /privacy (got ${link?.outerHTML})`);
});

const FILE_INFO = { companyName: 'Acme Plumbing', fileName: 'Acme Plumbing.ironbooks', location: 'C:\\Books', singleFile: true, hasUsers: true, fileId: 'f1', protected: false };

domTest('Sign in: the privacy line is in the sign-in box, without a link', async () => {
  stubFetch({ 'GET /api/company-file/info': { ...FILE_INFO, remote: false } });
  await mount(
    <>
      <Toaster />
      <LoginPage />
    </>,
  );
  await until(() => textOf().includes('Sign in to open this company file.'), 'the sign-in box');
  const note = await until(() => $('[data-privacy-note]'), 'the privacy line');
  check(said(note).includes(PRIVACY_FIRST_LINE), `the privacy line in full (got "${said(note)}")`);
  check(!note.querySelector('a'), 'no link to a page that cannot open before sign-in');
  check(said(note).includes('Privacy & Network lists everything that could ever leave this computer'), 'where to read more');
});

domTest('Sign in: a teammate over the network does not get the "this computer" line', async () => {
  stubFetch({ 'GET /api/company-file/info': { ...FILE_INFO, location: null, remote: true } });
  await mount(<LoginPage />);
  await until(() => $('[data-forgot-password="ask-admin"]'), 'the sign-in box for a teammate');
  await settle(60);
  check(!$('[data-privacy-note]'), 'the books are not on their computer: no line saying so');
});

domTest('Setup interview: the Welcome step of a new company shows the line, linked to Privacy & Network', async () => {
  // Nothing to pre-fill and no earlier interview: the first run.
  stubFetch({ 'GET /api/company': reply(404, { error: 'none' }), 'GET /api/company/setup-interview': null });
  await mount(<OnboardingPage />);
  await until(() => textOf().includes('Welcome to Ironbooks'), 'the Welcome step');
  const note = await until(() => $('[data-privacy-note]'), 'the privacy line');
  check(said(note).startsWith(PRIVACY_FIRST_LINE), `the privacy line in full (got "${said(note)}")`);
  const link = note.querySelector('a');
  check(link && link.getAttribute('href') === '/privacy' && said(link) === 'Learn more', `Learn more opens /privacy (got ${link?.outerHTML})`);
});

domTest('Setup interview: run again for a company in use, the Welcome step has no privacy line', async () => {
  // Answer the company once (a later re-render asks again and gets nothing), so the page settles.
  let asked = 0;
  stubFetch({
    'GET /api/company': () => (asked++ === 0 ? { name: 'Acme Plumbing', settings: {} } : reply(404, { error: 'once' })),
    'GET /api/company/setup-interview': { status: 'completed' },
  });
  await mount(<OnboardingPage />);
  await until(() => textOf().includes('Setup interview') && textOf().includes('Go through the questions again'), 'the re-run Welcome step');
  await settle(60);
  check(!$('[data-privacy-note]'), 'no privacy line on a re-run');
});

runDomTests();
