// Keep legacy identifiers and local-storage keys intact for existing users while
// replacing visible brand text (including content inserted later by the app).
(() => {
  const replace = (value) => value.replace(/fiora/gi, 'Chat');
  const updateText = (root) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const node of nodes) {
      if (/fiora/i.test(node.nodeValue || '')) node.nodeValue = replace(node.nodeValue);
    }
  };
  const updateAttributes = (root) => {
    if (root.nodeType === Node.ELEMENT_NODE) {
      for (const attribute of [...root.attributes]) {
        if (/fiora/i.test(attribute.value)) root.setAttribute(attribute.name, replace(attribute.value));
      }
      for (const element of root.querySelectorAll('[title],[placeholder],[aria-label],[alt]')) {
        for (const attribute of [...element.attributes]) {
          if (/fiora/i.test(attribute.value)) element.setAttribute(attribute.name, replace(attribute.value));
        }
      }
    }
  };
  const refresh = (root) => { updateText(root); updateAttributes(root); };
  refresh(document.documentElement);
  new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === 'characterData' && /fiora/i.test(record.target.nodeValue || '')) {
        record.target.nodeValue = replace(record.target.nodeValue);
      }
      for (const node of record.addedNodes) if (node.nodeType === Node.ELEMENT_NODE) refresh(node);
    }
  }).observe(document.documentElement, { subtree: true, childList: true, characterData: true });
})();
