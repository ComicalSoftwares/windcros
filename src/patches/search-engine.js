'use strict';
(() => {
  const settingsKey = 'windcros.settings.v1';
  try {
    const settings = JSON.parse(localStorage.getItem(settingsKey) || '{}');
    if (!settings.searchEngine || settings.searchEngine === 'windcros') {
      settings.searchEngine = 'google';
      localStorage.setItem(settingsKey, JSON.stringify(settings));
      window.location.reload();
      return;
    }
  } catch (error) {
    console.error('Unable to migrate the default search engine to Google.', error);
  }
})();