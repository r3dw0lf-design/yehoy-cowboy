// The game draws on a canvas as soon as it loads. On the server every drawing call does nothing.
export const blank = () => new Proxy(function () {}, { get: (_, k) => (k === Symbol.toPrimitive ? () => 0 : blank()), apply: () => blank(), set: () => true });
globalThis.document ??= { createElement: () => blank(), addEventListener() {}, removeEventListener() {} };
globalThis.window ??= { devicePixelRatio: 1, addEventListener() {}, removeEventListener() {} };
