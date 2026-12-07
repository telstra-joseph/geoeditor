(() => {
  'use strict';

  const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
  const symbols = /[\p{P}\p{S}\p{Z}]/u;
  const tokens = (value) => String(value).normalize('NFC').match(/[0-9]+|\P{M}\p{M}*|\p{M}+/gu) || [];

  function compare(first, second) {
    const a = tokens(first);
    const b = tokens(second);
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      const aSymbol = symbols.test(a[i]);
      const bSymbol = symbols.test(b[i]);
      if (aSymbol !== bSymbol) return aSymbol ? 1 : -1;
      const result = collator.compare(a[i], b[i]);
      if (result) return result;
    }
    return a.length - b.length;
  }

  globalThis.NameSort = { compare };
})();
