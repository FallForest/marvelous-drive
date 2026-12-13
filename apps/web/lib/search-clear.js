import {h} from './dom.js';
import {icon} from './format.js';

export function createSearchClearControl(input, {ariaLabel, onClear} = {}) {
  function sync() {
    if (input.value) button.removeAttribute('hidden');
    else button.setAttribute('hidden', 'hidden');
  }

  function clear({focus = true} = {}) {
    input.value = '';
    sync();
    if (typeof onClear === 'function') onClear();
    if (focus && typeof input.focus === 'function') input.focus({preventScroll: true});
  }

  const button = h('button', {
    class: 'search-clear',
    attrs: {type: 'button', 'aria-label': ariaLabel, hidden: input.value ? null : 'hidden'},
    on: {
      pointerdown: (event) => event.preventDefault(),
      mousedown: (event) => event.preventDefault(),
      click: () => clear(),
    },
  }, h('span', {class: 'search-clear-dot', 'aria-hidden': 'true', html: icon('x', 11)}));

  return {button, sync, clear};
}