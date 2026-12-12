import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNativeContextMenuOptions } from './native-context-menu.mjs';

test('app documents use renderer menus while browser pages retain native actions', () => {
  let urls = ['openchamber-ui://app/', 'http://127.0.0.1:5000/?miniChat=1'];
  const options = createNativeContextMenuOptions({
    labels: {}, isDev: false, getAppPageUrls: () => urls,
    clipboard: {}, ClipboardItem: class {}, onCopyError: () => assert.fail('unexpected clipboard operation'),
  });
  const shows = pageURL => options.shouldShowMenu({}, { pageURL });
  assert.equal(shows('openchamber-ui://app/'), false);
  assert.equal(shows('http://127.0.0.1:5000/?miniChat=1'), false);
  assert.equal(shows('http://127.0.0.1:6000/'), true);
  assert.equal(shows('https://example.com/'), true);
  urls = ['https://remote.example.com/'];
  assert.equal(shows('https://remote.example.com/'), false);
  assert.equal(options.showCopyImage, true);
  assert.equal(options.showCopyLink, true);
  assert.equal(options.showSaveImageAs, true);
});
