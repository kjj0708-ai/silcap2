const { app, BrowserWindow, globalShortcut, Tray, Menu, screen, ipcMain, desktopCapturer } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');

let tray = null;
let selectorWin = null;
let isCapturing = false;

const SAVE_DIR = path.join(os.homedir(), 'Downloads', '실캡쳐2');
if (!fs.existsSync(SAVE_DIR)) fs.mkdirSync(SAVE_DIR, { recursive: true });

// ── 앱 단일 인스턴스 보장 ─────────────────────────────────────
const lock = app.requestSingleInstanceLock();
if (!lock) { app.quit(); }

app.whenReady().then(() => {
  // Windows 시작 시 자동 실행 등록
  app.setLoginItemSettings({
    openAtLogin: true,
    name: '실캡쳐2'
  });

  setupTray();
  registerHotkey();
});

app.on('window-all-closed', (e) => e.preventDefault()); // 트레이 앱이므로 유지

// ── 트레이 설정 ───────────────────────────────────────────────
function setupTray() {
  // 패키징 여부에 따라 아이콘 경로 결정
  const iconPath = app.isPackaged
    ? path.join(process.resourcesPath, 'icon.ico')
    : path.join(__dirname, 'icon.ico');
  tray = new Tray(iconPath);
  tray.setToolTip('실캡쳐2  |  Alt+S 로 캡쳐');

  const isAutoLaunch = app.getLoginItemSettings().openAtLogin;
  const menu = Menu.buildFromTemplate([
    {
      label: '📸 영역 캡쳐  (Alt+S)',
      click: startCapture
    },
    {
      label: '저장 폴더 열기',
      click: () => require('electron').shell.openPath(SAVE_DIR)
    },
    { type: 'separator' },
    {
      label: '윈도우 시작 시 자동 실행',
      type: 'checkbox',
      checked: isAutoLaunch,
      click: (item) => {
        app.setLoginItemSettings({ openAtLogin: item.checked, name: '실캡쳐2' });
      }
    },
    { type: 'separator' },
    {
      label: '종료',
      click: () => { app.quit(); }
    }
  ]);

  tray.setContextMenu(menu);
  tray.on('click', startCapture); // 트레이 아이콘 클릭으로도 실행
}

// ── 전역 단축키 ───────────────────────────────────────────────
function registerHotkey() {
  const ok = globalShortcut.register('Alt+S', startCapture);
  if (!ok) console.error('[실캡쳐2] Alt+S 단축키 등록 실패');
}

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
});

// ── 캡쳐 시작 ─────────────────────────────────────────────────
function startCapture() {
  if (isCapturing) return;
  isCapturing = true;

  // 기존 창 닫기
  if (selectorWin && !selectorWin.isDestroyed()) {
    selectorWin.close();
    selectorWin = null;
  }

  // 전체 화면 크기 (멀티모니터 포함)
  const displays = screen.getAllDisplays();
  let minX = 0, minY = 0, maxX = 0, maxY = 0;
  for (const d of displays) {
    minX = Math.min(minX, d.bounds.x);
    minY = Math.min(minY, d.bounds.y);
    maxX = Math.max(maxX, d.bounds.x + d.bounds.width);
    maxY = Math.max(maxY, d.bounds.y + d.bounds.height);
  }
  const totalW = maxX - minX;
  const totalH = maxY - minY;

  // 전체화면 오버레이 창 생성
  selectorWin = new BrowserWindow({
    x: minX, y: minY,
    width: totalW, height: totalH,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    movable: false,
    enableLargerThanScreen: true,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false
    }
  });

  selectorWin.loadFile(path.join(__dirname, 'selector.html'));
  selectorWin.setFullScreen(true);
  selectorWin.focus();

  selectorWin.on('closed', () => {
    selectorWin = null;
    isCapturing = false;
  });
}

// ── IPC: 영역 선택 완료 → 캡쳐 & 저장 ───────────────────────
ipcMain.handle('capture-region', async (event, rect) => {
  // 선택 창 숨기기 (화면에서 제거 후 캡쳐)
  if (selectorWin && !selectorWin.isDestroyed()) selectorWin.hide();
  await new Promise(r => setTimeout(r, 150));

  try {
    // 전체 화면 스크린샷 (충분히 큰 해상도로)
    const primaryDisplay = screen.getPrimaryDisplay();
    const { scaleFactor } = primaryDisplay;

    const allDisplays = screen.getAllDisplays();
    let totalW = 0, totalH = 0;
    for (const d of allDisplays) {
      totalW = Math.max(totalW, d.bounds.x + d.bounds.width);
      totalH = Math.max(totalH, d.bounds.y + d.bounds.height);
    }

    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: {
        width: Math.round(totalW * scaleFactor),
        height: Math.round(totalH * scaleFactor)
      }
    });

    if (!sources.length) throw new Error('화면 캡쳐 소스 없음');

    // 가장 큰 화면 소스 선택
    const source = sources.sort((a, b) =>
      b.thumbnail.getSize().width - a.thumbnail.getSize().width
    )[0];

    const img = source.thumbnail;
    const imgSize = img.getSize();
    const scaleX = imgSize.width / rect.screenW;
    const scaleY = imgSize.height / rect.screenH;

    // 크롭 (bounds 체크)
    const cropX = Math.max(0, Math.round(rect.x * scaleX));
    const cropY = Math.max(0, Math.round(rect.y * scaleY));
    const cropW = Math.min(Math.round(rect.w * scaleX), imgSize.width - cropX);
    const cropH = Math.min(Math.round(rect.h * scaleY), imgSize.height - cropY);

    if (cropW <= 0 || cropH <= 0) throw new Error('크롭 영역이 너무 작음');

    const cropped = img.crop({ x: cropX, y: cropY, width: cropW, height: cropH });

    // 저장
    const ts = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 15);
    const savePath = path.join(SAVE_DIR, `capture_${ts}.png`);
    fs.writeFileSync(savePath, cropped.toPNG());

    // 저장된 파일 열기 (탐색기에서 선택)
    require('electron').shell.showItemInFolder(savePath);

    return { ok: true, path: savePath };
  } catch (e) {
    console.error('[실캡쳐2] 캡쳐 오류:', e);
    return { ok: false, error: e.message };
  } finally {
    if (selectorWin && !selectorWin.isDestroyed()) selectorWin.close();
  }
});

// ── IPC: 취소 ─────────────────────────────────────────────────
ipcMain.on('cancel-capture', () => {
  if (selectorWin && !selectorWin.isDestroyed()) selectorWin.close();
});
