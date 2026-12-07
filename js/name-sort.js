(() => {
  'use strict';

  const collator = new Intl.Collator('en', { sensitivity: 'base' });
  const excelOrder = new Map(Array.from('0123456789 !"#$%&()*,./:;?@[\\]^_`{|}~+<=>', (char, index) => [char, index]));

  function compare(first, second) {
    const a = String(first).normalize('NFC');
    const b = String(second).normalize('NFC');
    const aKey = Array.from(a.replace(/['-]/g, ''));
    const bKey = Array.from(b.replace(/['-]/g, ''));
    for (let i = 0; i < Math.min(aKey.length, bKey.length); i++) {
      const aRank = excelOrder.get(aKey[i]);
      const bRank = excelOrder.get(bKey[i]);
      const result = aRank === undefined && bRank === undefined
        ? collator.compare(aKey[i], bKey[i])
        : (aRank ?? excelOrder.size) - (bRank ?? excelOrder.size);
      if (result) return result;
    }
    return aKey.length - bKey.length || (a.match(/-/g)?.length ?? 0) - (b.match(/-/g)?.length ?? 0);
  }

  globalThis.NameSort = { compare };
})();
