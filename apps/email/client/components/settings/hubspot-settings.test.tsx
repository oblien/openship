import { expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { channelDescription } from '@/app/(routes)/settings/notifications/page';
import { defaultHubSpotOptions, HubSpotChoices } from './hubspot-settings';

const paused = {
  id: 'channel',
  kind: 'hubspot',
  preferences: { label: 'Sales' },
  issue: 'delivery',
  enabled: false,
  lastSentAt: null,
  hubspot: { account: '123', options: defaultHubSpotOptions, stage: undefined },
} as const;

it('explains what resuming a failed HubSpot sync will skip', () => {
  const message = channelDescription(paused);
  expect(message).toContain('Check HubSpot');
  expect(message).toContain('only new mail');
  expect(message).toContain('missed messages');
});

it('distinguishes automatic retries and other notification channels', () => {
  expect(channelDescription({ ...paused, enabled: true })).toBe('Delivery failed. Retrying automatically.');
  expect(channelDescription({ ...paused, kind: 'slack', hubspot: undefined })).toBe(
    'Delivery failed. Paused after repeated failures.',
  );
});

function choices(includeBody: boolean, includeAttachments: boolean) {
  const options = { ...defaultHubSpotOptions, includeBody, includeAttachments };
  return renderToStaticMarkup(<HubSpotChoices options={options} update={() => {}} />);
}

it('shows the encoded message limit once when sharing text or files', () => {
  expect(choices(false, false)).not.toContain('8 MiB');
  for (const html of [choices(true, false), choices(false, true), choices(true, true)]) {
    expect(html.split('8 MiB')).toHaveLength(2);
    expect(html).toContain('including encoding');
  }
});

it('shows only the limits for the selected content', () => {
  const text = choices(true, false);
  expect(text).toContain('32,000');
  expect(text).not.toContain('2 MiB');
  const files = choices(false, true);
  expect(files).not.toContain('32,000');
  expect(files).toContain('10 private files');
  expect(files).toContain('2 MiB each and 5 MiB total');
});
