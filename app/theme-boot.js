(function () {
  try {
    var themes = ['dark', 'light', 'sky', 'amber', 'cb'];
    var theme = localStorage.getItem('tt:theme');
    if (theme && themes.indexOf(theme) >= 0) {
      document.documentElement.dataset.theme = theme;
      document.documentElement.dataset.mode = theme === 'light' || theme === 'sky' || theme === 'amber' ? 'light' : 'dark';
    }
    if (new URLSearchParams(location.search).get('ui') !== 'legacy') {
      var script = document.currentScript;
      if (script && script.getAttribute('data-ui-kit') === 'early') {
        document.documentElement.dataset.uiKit = 'on';
        if (document.body) document.body.dataset.uiKit = 'on';
      } else {
        document.documentElement.dataset.uiPre = 'on';
      }
    }
  } catch (e) {}
})();
