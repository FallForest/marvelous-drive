import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {installFakeDom} from './fake-dom.js';
import {createSearchClearControl} from '../lib/search-clear.js';

describe('search clear control', () => {
  it('starts hidden for an empty input and tracks input changes', () => {
    const {document, body} = installFakeDom();
    const input = document.createElement('input');
    body.appendChild(input);
    const control = createSearchClearControl(input, {ariaLabel: '清空搜索'});
    body.appendChild(control.button);

    assert.equal(control.button.hasAttribute('hidden'), true);
    input.value = '报告';
    control.sync();
    assert.equal(control.button.hasAttribute('hidden'), false);
    input.value = '';
    control.sync();
    assert.equal(control.button.hasAttribute('hidden'), true);
  });

  it('prevents pointer focus loss, clears the value, and restores input focus', () => {
    const {document, body} = installFakeDom();
    const input = document.createElement('input');
    input.value = '报告';
    body.appendChild(input);
    const observations = [];
    const control = createSearchClearControl(input, {
      ariaLabel: '清空搜索',
      onClear: () => observations.push({value: input.value, hidden: control.button.hasAttribute('hidden')}),
    });
    body.appendChild(control.button);

    for (const type of ['pointerdown', 'mousedown']) {
      const event = {prevented: false, preventDefault() { this.prevented = true; }};
      control.button.emit(type, event);
      assert.equal(event.prevented, true);
    }

    control.button.emit('click', {});

    assert.equal(input.value, '');
    assert.equal(control.button.hasAttribute('hidden'), true);
    assert.deepEqual(observations, [{value: '', hidden: true}]);
    assert.equal(document.activeElement, input);
    assert.deepEqual(input.lastFocusOptions, {preventScroll: true});
  });

  it('can clear without moving focus for Escape handling', () => {
    const {document, body} = installFakeDom();
    const input = document.createElement('input');
    input.value = '报告';
    body.appendChild(input);
    const control = createSearchClearControl(input, {ariaLabel: '清空搜索'});
    body.appendChild(control.button);

    control.clear({focus: false});

    assert.equal(input.value, '');
    assert.equal(control.button.hasAttribute('hidden'), true);
    assert.equal(document.activeElement, body);
  });
});