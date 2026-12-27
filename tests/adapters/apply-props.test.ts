import { describe, expect, it } from 'vitest';
import { applyProps } from '../../packages/dom/src/index.js';

type Listener = (...args: unknown[]) => unknown;

type Call =
  | { readonly method: 'setAttribute'; readonly name: string; readonly value: unknown }
  | { readonly method: 'removeAttribute'; readonly name: string }
  | { readonly method: 'addEventListener'; readonly name: string; readonly listener: unknown }
  | { readonly method: 'removeEventListener'; readonly name: string; readonly listener: unknown };

interface FakeElement {
  /** Every call of the four methods, in order. */
  readonly calls: Call[];
  /** The attributes the element has now. */
  readonly attributes: Map<string, unknown>;
  /** The listeners the element has now. */
  readonly listeners: Array<{ readonly name: string; readonly listener: unknown }>;
  readonly element: Element;
  setCalls(): Array<[string, unknown]>;
  removedAttributes(): string[];
  added(): Array<[string, unknown]>;
  removed(): Array<[string, unknown]>;
  listenersOf(name: string): unknown[];
}

/** A stand-in for a DOM element: the four methods applyProps uses, recording the calls and keeping the current state. */
function fakeElement(): FakeElement {
  const calls: Call[] = [];
  const attributes = new Map<string, unknown>();
  const listeners: Array<{ name: string; listener: unknown }> = [];
  const target = {
    setAttribute(name: string, value: unknown): void {
      calls.push({ method: 'setAttribute', name, value });
      attributes.set(name, value);
    },
    removeAttribute(name: string): void {
      calls.push({ method: 'removeAttribute', name });
      attributes.delete(name);
    },
    addEventListener(name: string, listener: unknown): void {
      calls.push({ method: 'addEventListener', name, listener });
      if (!listeners.some((entry) => entry.name === name && entry.listener === listener)) listeners.push({ name, listener });
    },
    removeEventListener(name: string, listener: unknown): void {
      calls.push({ method: 'removeEventListener', name, listener });
      const index = listeners.findIndex((entry) => entry.name === name && entry.listener === listener);
      if (index !== -1) listeners.splice(index, 1);
    },
  };
  return {
    calls,
    attributes,
    listeners,
    element: target as unknown as Element,
    setCalls: () => calls.flatMap((call) => (call.method === 'setAttribute' ? [[call.name, call.value] as [string, unknown]] : [])),
    removedAttributes: () => calls.flatMap((call) => (call.method === 'removeAttribute' ? [call.name] : [])),
    added: () => calls.flatMap((call) => (call.method === 'addEventListener' ? [[call.name, call.listener] as [string, unknown]] : [])),
    removed: () => calls.flatMap((call) => (call.method === 'removeEventListener' ? [[call.name, call.listener] as [string, unknown]] : [])),
    listenersOf: (name) => listeners.filter((entry) => entry.name === name).map((entry) => entry.listener),
  };
}

function handler(): Listener {
  return () => undefined;
}

describe('@filetto/dom: applyProps(偽物の要素)', () => {
  describe('[1] on で始まるキーの関数は、出来事のリスナーにする', () => {
    it.each([
      { key: 'onClick', event: 'click' },
      { key: 'onKeyDown', event: 'keydown' },
      { key: 'onDoubleClick', event: 'dblclick' },
    ])('F-004/AC-12 [1] $key の関数は、$event のリスナーとして、渡した関数そのものを登録し、属性にしない', ({ key, event }) => {
      const fake = fakeElement();
      const listener = handler();

      applyProps(fake.element, { [key]: listener });

      expect(fake.added()).toHaveLength(1);
      expect(fake.added()[0]?.[0]).toBe(event);
      expect(fake.added()[0]?.[1]).toBe(listener);
      expect(fake.listeners).toHaveLength(1);
      expect(fake.listenersOf(event)).toEqual([listener]);
      expect(fake.listenersOf(event)[0]).toBe(listener);
      expect(fake.setCalls()).toEqual([]);
      expect(fake.attributes.size).toBe(0);
    });

    it('F-004/AC-12 [1] onDoubleClick は doubleclick という名前では登録しない', () => {
      const fake = fakeElement();

      applyProps(fake.element, { onDoubleClick: handler() });

      expect(fake.added().map(([name]) => name)).toEqual(['dblclick']);
    });
  });

  describe('[2] aria- で始まるキーの boolean', () => {
    it("F-004/AC-12 [2] 'aria-selected': false は、文字列 'false' の属性にし、属性を外さない", () => {
      const fake = fakeElement();

      applyProps(fake.element, { 'aria-selected': false });

      expect(fake.setCalls()).toEqual([['aria-selected', 'false']]);
      expect(fake.removedAttributes()).toEqual([]);
      expect(fake.attributes.get('aria-selected')).toBe('false');
    });

    it("F-004/AC-12 [2] 'aria-selected': true は、文字列 'true' の属性にする", () => {
      const fake = fakeElement();

      applyProps(fake.element, { 'aria-selected': true });

      expect(fake.setCalls()).toEqual([['aria-selected', 'true']]);
      expect(fake.removedAttributes()).toEqual([]);
      expect(fake.attributes.get('aria-selected')).toBe('true');
    });
  });

  describe('[3] aria- で始まらないキーの boolean', () => {
    it("F-004/AC-12 [3] disabled: true は、空文字の属性を付ける", () => {
      const fake = fakeElement();

      applyProps(fake.element, { disabled: true });

      expect(fake.setCalls()).toEqual([['disabled', '']]);
      expect(fake.removedAttributes()).toEqual([]);
      expect(fake.attributes.get('disabled')).toBe('');
    });

    it('F-004/AC-12 [3] disabled: false は、属性を外し、設定しない', () => {
      const fake = fakeElement();
      fake.attributes.set('disabled', '');

      applyProps(fake.element, { disabled: false });

      expect(fake.removedAttributes()).toEqual(['disabled']);
      expect(fake.setCalls()).toEqual([]);
      expect(fake.attributes.has('disabled')).toBe(false);
    });
  });

  describe('[4] undefined・null は属性を外す', () => {
    it.each([
      { label: 'undefined', value: undefined },
      { label: 'null', value: null },
    ])("F-004/AC-12 [4] 'aria-activedescendant': $label は、属性を外し、文字列を設定しない", ({ value }) => {
      const fake = fakeElement();
      fake.attributes.set('aria-activedescendant', 'x-1');

      applyProps(fake.element, { 'aria-activedescendant': value });

      expect(fake.removedAttributes()).toEqual(['aria-activedescendant']);
      expect(fake.setCalls()).toEqual([]);
      expect(fake.attributes.has('aria-activedescendant')).toBe(false);
    });
  });

  describe('[5] tabIndex', () => {
    it("F-004/AC-12 [5] tabIndex: 0 は、属性 tabindex を '0' にし、tabIndex という名前の属性を設定しない", () => {
      const fake = fakeElement();

      applyProps(fake.element, { tabIndex: 0 });

      expect(fake.setCalls()).toEqual([['tabindex', '0']]);
      expect(fake.attributes.has('tabIndex')).toBe(false);
      expect(fake.removedAttributes()).toEqual([]);
    });

    it("F-004/AC-12 [5] tabIndex: -1 は、属性 tabindex を '-1' にする", () => {
      const fake = fakeElement();

      applyProps(fake.element, { tabIndex: -1 });

      expect(fake.setCalls()).toEqual([['tabindex', '-1']]);
    });
  });

  describe('[6] そのほかの文字列・数値', () => {
    it.each([
      { key: 'role', value: 'option', expected: 'option' },
      { key: 'id', value: 'x-1', expected: 'x-1' },
      { key: 'type', value: 'button', expected: 'button' },
      { key: 'data-kind', value: 'file', expected: 'file' },
      { key: 'data-count', value: 5, expected: '5' },
      { key: 'data-count', value: 0, expected: '0' },
      { key: 'title', value: '', expected: '' },
    ])('F-004/AC-12 [6] $key: $value は、同じ名前の属性に、文字列 "$expected" で設定する', ({ key, value, expected }) => {
      const fake = fakeElement();

      applyProps(fake.element, { [key]: value });

      expect(fake.setCalls()).toEqual([[key, expected]]);
      expect(fake.setCalls()[0]?.[1]).toBeTypeOf('string');
      expect(fake.removedAttributes()).toEqual([]);
      expect(fake.added()).toEqual([]);
    });
  });

  describe('[7] リスナーにしないもの', () => {
    it('F-004/AC-12 [7] 値が関数でも、キーが on で始まらないものは、リスナーとして登録しない', () => {
      const fake = fakeElement();

      const release = applyProps(fake.element, { handler: handler(), click: handler() });

      expect(fake.added()).toEqual([]);
      expect(fake.listeners).toHaveLength(0);

      release();
      expect(fake.removed()).toEqual([]);
    });

    it('F-004/AC-12 [7] キーが on で始まっても、値が文字列のものは、リスナーにせず、属性として設定する', () => {
      const fake = fakeElement();

      applyProps(fake.element, { onClick: 'zzq-click' });

      expect(fake.added()).toEqual([]);
      expect(fake.listeners).toHaveLength(0);
      expect(fake.setCalls()).toEqual([['onClick', 'zzq-click']]);
    });
  });

  describe('[8] 戻り値の関数', () => {
    it('F-004/AC-12 [8] 呼ぶと、登録したときと同じ名前・同じ関数で、リスナーをすべて外し、属性は外さない', () => {
      const fake = fakeElement();
      const onClick = handler();
      const onDoubleClick = handler();
      const onKeyDown = handler();

      const release = applyProps(fake.element, { role: 'option', 'aria-selected': true, disabled: true, onClick, onDoubleClick, onKeyDown });

      expect(fake.listeners).toHaveLength(3);
      expect(fake.removed()).toEqual([]);
      const added = fake.added();

      release();

      expect(fake.listeners).toHaveLength(0);
      const removed = fake.removed();
      expect(removed).toHaveLength(3);
      for (const [name, listener] of added) {
        expect(removed.filter(([removedName, removedListener]) => removedName === name && removedListener === listener), name).toHaveLength(1);
      }
      expect(removed.find(([name]) => name === 'click')?.[1]).toBe(onClick);
      expect(removed.find(([name]) => name === 'dblclick')?.[1]).toBe(onDoubleClick);
      expect(removed.find(([name]) => name === 'keydown')?.[1]).toBe(onKeyDown);

      expect(fake.removedAttributes()).toEqual([]);
      expect(Object.fromEntries(fake.attributes)).toEqual({ role: 'option', 'aria-selected': 'true', disabled: '' });
    });

    it('F-004/AC-12 [8] リスナーが 1 つも無い属性の組でも、戻り値は関数で、呼んでも例外にならず、何も外さない', () => {
      const fake = fakeElement();

      const release = applyProps(fake.element, { role: 'option', id: 'x-1' });

      expect(release).toBeTypeOf('function');
      const before = fake.calls.length;
      expect(() => release()).not.toThrow();
      expect(fake.removed()).toEqual([]);
      expect(fake.removedAttributes()).toEqual([]);
      expect(fake.calls).toHaveLength(before);
      expect(Object.fromEntries(fake.attributes)).toEqual({ role: 'option', id: 'x-1' });
    });
  });

  describe('[9] 空の属性の組', () => {
    it('F-004/AC-12 [9] 空のオブジェクトを渡すと、要素のどのメソッドも呼ばず、戻り値は呼べる関数である', () => {
      const fake = fakeElement();

      const release = applyProps(fake.element, {});

      expect(fake.calls).toEqual([]);
      expect(release).toBeTypeOf('function');
      expect(() => release()).not.toThrow();
      expect(fake.calls).toEqual([]);
    });
  });

  describe('[10] 1 回の呼び出しで全部のキーを処理する', () => {
    it('F-004/AC-12 [10] 行の属性の組: 属性 4 つと、click・dblclick のリスナー 2 つになる', () => {
      const fake = fakeElement();
      const onClick = handler();
      const onDoubleClick = handler();

      applyProps(fake.element, { id: 'x-1', role: 'option', 'aria-selected': false, 'data-kind': 'file', onClick, onDoubleClick });

      expect(Object.fromEntries(fake.attributes)).toEqual({ id: 'x-1', role: 'option', 'aria-selected': 'false', 'data-kind': 'file' });
      expect(fake.setCalls()).toHaveLength(4);
      expect(fake.removedAttributes()).toEqual([]);
      expect(fake.listeners).toHaveLength(2);
      expect(fake.added()).toHaveLength(2);
      expect(fake.listenersOf('click')).toEqual([onClick]);
      expect(fake.listenersOf('click')[0]).toBe(onClick);
      expect(fake.listenersOf('dblclick')).toEqual([onDoubleClick]);
      expect(fake.listenersOf('dblclick')[0]).toBe(onDoubleClick);
    });

    it('F-004/AC-12 [10] 一覧の属性の組: role・tabindex・aria-busy="false" を設定し、aria-activedescendant を外し、keydown のリスナーが 1 つ', () => {
      const fake = fakeElement();
      fake.attributes.set('aria-activedescendant', 'x-1');
      const onKeyDown = handler();

      applyProps(fake.element, { role: 'listbox', tabIndex: 0, 'aria-busy': false, 'aria-activedescendant': undefined, onKeyDown });

      expect(Object.fromEntries(fake.attributes)).toEqual({ role: 'listbox', tabindex: '0', 'aria-busy': 'false' });
      expect(fake.setCalls()).toHaveLength(3);
      expect(fake.removedAttributes()).toEqual(['aria-activedescendant']);
      expect(fake.listeners).toHaveLength(1);
      expect(fake.added()).toHaveLength(1);
      expect(fake.listenersOf('keydown')[0]).toBe(onKeyDown);
    });
  });

  describe('[11] 解除してから当て直す', () => {
    it('F-004/AC-12 [11] 古い属性の組を解除してから新しい属性の組を当てると、リスナーは新しいものだけになる', () => {
      const fake = fakeElement();
      const oldClick = handler();
      const oldKeyDown = handler();
      const newClick = handler();

      const releaseOld = applyProps(fake.element, { onClick: oldClick, onKeyDown: oldKeyDown });
      releaseOld();
      const releaseNew = applyProps(fake.element, { onClick: newClick });

      expect(fake.listeners).toHaveLength(1);
      expect(fake.listenersOf('click')).toHaveLength(1);
      expect(fake.listenersOf('click')[0]).toBe(newClick);
      expect(fake.listenersOf('keydown')).toEqual([]);
      expect(fake.listeners.some((entry) => entry.listener === oldClick || entry.listener === oldKeyDown)).toBe(false);

      releaseNew();
      expect(fake.listeners).toHaveLength(0);
    });

    it("F-004/AC-12 [11] 'aria-selected': false の後に true を当てると 'true' に、disabled: true の後に false を当てると属性が無くなる", () => {
      const fake = fakeElement();

      const release = applyProps(fake.element, { 'aria-selected': false, disabled: true, role: 'option', id: 'x-1' });
      expect(Object.fromEntries(fake.attributes)).toEqual({ 'aria-selected': 'false', disabled: '', role: 'option', id: 'x-1' });

      release();
      applyProps(fake.element, { 'aria-selected': true, disabled: false, role: 'option', id: 'x-2' });

      expect(fake.attributes.get('aria-selected')).toBe('true');
      expect(fake.attributes.has('disabled')).toBe(false);
      expect(Object.fromEntries(fake.attributes)).toEqual({ 'aria-selected': 'true', role: 'option', id: 'x-2' });
    });
  });
});
