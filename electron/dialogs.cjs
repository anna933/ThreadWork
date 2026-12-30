const { BrowserWindow, dialog, ipcMain } = require('electron');

/**
 * Окна alert/confirm для интерфейса. Встроенные в Chromium на Windows после закрытия оставляют страницу без фокуса
 * клавиатуры: поля видны, но в них нельзя печатать, пока не переключишься в другое окно и обратно.
 * Страница ждёт ответа (sendSync), а главный процесс работает: диалог асинхронный, агенты не останавливаются.
 */
function registerDialogs() {
  ipcMain.on('dialog:ask', async (e, kind, message) => {
    const confirm = kind === 'confirm';
    let ok = false;
    const win = BrowserWindow.fromWebContents(e.sender);
    try {
      const opts = {
        type: confirm ? 'question' : 'warning', title: 'ThreadWork', message: String(message ?? ''),
        buttons: confirm ? ['ОК', 'Отмена'] : ['ОК'], defaultId: 0, cancelId: confirm ? 1 : 0, noLink: true,
      };
      const r = await (win ? dialog.showMessageBox(win, opts) : dialog.showMessageBox(opts));
      ok = r.response === 0;
    } catch (err) {
      console.error('dialog:ask', err);
    } finally {
      e.returnValue = ok; // без ответа страница зависла бы
      if (win && !win.isDestroyed()) win.webContents.focus();
    }
  });
}

module.exports = { registerDialogs };
