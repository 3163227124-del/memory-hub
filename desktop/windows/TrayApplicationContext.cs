using System;
using System.Diagnostics;
using System.Drawing;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace MemoryHub.Desktop
{
    internal sealed class TrayApplicationContext : ApplicationContext
    {
        private readonly string appRoot;
        private readonly string webView2Dir;
        private readonly ServerProcessManager serverManager;
        private readonly SingleInstanceManager singleInstance;
        private readonly Control uiDispatcher;
        private readonly NotifyIcon trayIcon;
        private readonly ContextMenuStrip trayMenu;
        private readonly ToolStripMenuItem openMenuItem;
        private readonly ToolStripMenuItem openInBrowserMenuItem;
        private readonly Icon largeIcon;
        private readonly Icon smallIcon;

        private MainWindow mainWindow;
        private Uri serviceUri;
        private bool usingBrowserFallback;
        private bool shownTrayTip;
        private bool wakeRequestedDuringStartup;
        private bool exiting;
        private int exitCode;

        internal TrayApplicationContext(
            string appRoot,
            string webView2Dir,
            SingleInstanceManager singleInstance)
        {
            this.appRoot = appRoot;
            this.webView2Dir = webView2Dir;
            this.singleInstance = singleInstance;

            uiDispatcher = new Control();
            IntPtr handle = uiDispatcher.Handle;
            if (handle == IntPtr.Zero)
            {
                throw new InvalidOperationException("无法初始化消息调度控件。");
            }

            NativeMethods.LoadExecutableIcons(Application.ExecutablePath, out largeIcon, out smallIcon);

            serverManager = new ServerProcessManager(appRoot);
            serverManager.UnexpectedExit += OnServerUnexpectedExit;

            trayMenu = new ContextMenuStrip();
            openMenuItem = new ToolStripMenuItem("打开 Memory Hub");
            openMenuItem.Font = new Font(openMenuItem.Font, FontStyle.Bold);
            openMenuItem.Click += OnOpenRequested;
            openMenuItem.Enabled = false;

            openInBrowserMenuItem = new ToolStripMenuItem("在浏览器中打开");
            openInBrowserMenuItem.Click += OnOpenInBrowserRequested;
            openInBrowserMenuItem.Enabled = false;

            ToolStripMenuItem exitMenuItem = new ToolStripMenuItem("退出");
            exitMenuItem.Click += OnExitRequested;

            trayMenu.Items.Add(openMenuItem);
            trayMenu.Items.Add(openInBrowserMenuItem);
            trayMenu.Items.Add(new ToolStripSeparator());
            trayMenu.Items.Add(exitMenuItem);

            trayIcon = new NotifyIcon();
            trayIcon.Text = "Memory Hub（正在启动）";
            trayIcon.Icon = smallIcon ?? largeIcon ?? SystemIcons.Application;
            trayIcon.ContextMenuStrip = trayMenu;
            trayIcon.Visible = true;
            trayIcon.DoubleClick += OnOpenRequested;

            singleInstance.ActivateRequested += OnExternalActivateRequested;
            singleInstance.StartListening();

            BeginStartup();
        }

        internal int ExitCode
        {
            get { return exitCode; }
        }

        private void BeginStartup()
        {
            Task.Factory.StartNew(() =>
            {
                ServerStartResult result = serverManager.StartAndWaitReady();
                MarshalToUi(() => CompleteStartup(result));
            });
        }

        private void CompleteStartup(ServerStartResult result)
        {
            if (exiting)
            {
                return;
            }

            if (!result.Success)
            {
                exitCode = 1;
                HideTrayIcon();
                MessageBox.Show(result.ErrorMessage, "Memory Hub 启动失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
                ExitInternal();
                return;
            }

            serviceUri = result.BaseUri;
            trayIcon.Text = BuildTrayText(serviceUri);
            openMenuItem.Enabled = true;
            openInBrowserMenuItem.Enabled = true;

            string unavailableReason;
            if (WebViewHostFactory.IsRuntimeAvailable(webView2Dir, out unavailableReason))
            {
                LaunchNativeWindow();
            }
            else
            {
                SwitchToBrowserFallback(unavailableReason);
            }
        }

        private void LaunchNativeWindow()
        {
            IBrowserHost host;
            try
            {
                host = WebViewHostFactory.Create(appRoot);
            }
            catch (Exception ex)
            {
                SwitchToBrowserFallback("无法创建 WebView2 视图。" + ex.Message);
                return;
            }

            mainWindow = new MainWindow(
                host,
                serviceUri,
                largeIcon,
                smallIcon,
                OnWindowHiddenToTray,
                OnWebViewRuntimeFailure);
            mainWindow.FormClosed += OnMainWindowClosed;
            mainWindow.Show();
            if (wakeRequestedDuringStartup)
            {
                wakeRequestedDuringStartup = false;
                mainWindow.RestoreAndFocus();
            }
        }

        private void OnWebViewRuntimeFailure(string reason)
        {
            MarshalToUi(() =>
            {
                if (exiting || usingBrowserFallback)
                {
                    return;
                }

                if (mainWindow != null)
                {
                    MainWindow failedWindow = mainWindow;
                    mainWindow = null;
                    failedWindow.FormClosed -= OnMainWindowClosed;
                    failedWindow.AllowCloseAndExit();
                    failedWindow.Dispose();
                }

                SwitchToBrowserFallback(reason);
            });
        }

        private void SwitchToBrowserFallback(string reason)
        {
            usingBrowserFallback = true;
            openMenuItem.Text = "在浏览器中打开";
            openInBrowserMenuItem.Visible = false;

            OpenInDefaultBrowser();
            string message = string.IsNullOrEmpty(reason)
                ? "已使用默认浏览器打开。右键托盘图标可重新打开或退出。"
                : reason + " 已使用默认浏览器打开。右键托盘图标可重新打开或退出。";
            trayIcon.ShowBalloonTip(5000, "Memory Hub", message, ToolTipIcon.Info);
        }

        private void OnWindowHiddenToTray()
        {
            if (!shownTrayTip && !exiting)
            {
                shownTrayTip = true;
                trayIcon.ShowBalloonTip(3500, "Memory Hub", "已最小化到系统托盘。双击托盘图标重新打开，右键可退出。", ToolTipIcon.Info);
            }
        }

        private void OnMainWindowClosed(object sender, FormClosedEventArgs e)
        {
            if (!exiting && !usingBrowserFallback)
            {
                ExitInternal();
            }
        }

        private void OnOpenRequested(object sender, EventArgs e)
        {
            if (exiting || serviceUri == null)
            {
                return;
            }

            if (usingBrowserFallback || mainWindow == null)
            {
                OpenInDefaultBrowser();
                return;
            }

            mainWindow.RestoreAndFocus();
        }

        private void OnOpenInBrowserRequested(object sender, EventArgs e)
        {
            if (!exiting && serviceUri != null)
            {
                OpenInDefaultBrowser();
            }
        }

        private void OnExternalActivateRequested(object sender, EventArgs e)
        {
            MarshalToUi(() =>
            {
                if (exiting)
                {
                    return;
                }
                if (serviceUri == null)
                {
                    wakeRequestedDuringStartup = true;
                    return;
                }
                OnOpenRequested(this, EventArgs.Empty);
            });
        }

        private void OnServerUnexpectedExit(string message)
        {
            MarshalToUi(() =>
            {
                if (exiting)
                {
                    return;
                }
                exitCode = 1;
                HideTrayIcon();
                MessageBox.Show(message, "Memory Hub 服务已退出", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                ExitInternal();
            });
        }

        private void OnExitRequested(object sender, EventArgs e)
        {
            ExitInternal();
        }

        private void OpenInDefaultBrowser()
        {
            if (serviceUri == null)
            {
                return;
            }

            try
            {
                ProcessStartInfo browserInfo = new ProcessStartInfo();
                browserInfo.FileName = serviceUri.AbsoluteUri;
                browserInfo.UseShellExecute = true;
                Process.Start(browserInfo);
            }
            catch (Exception ex)
            {
                MessageBox.Show(
                    "无法打开默认浏览器。\n请手动访问 " + serviceUri.AbsoluteUri + "\n\n" + ex.Message,
                    "Memory Hub",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Warning);
            }
        }

        private void ExitInternal()
        {
            if (exiting)
            {
                return;
            }
            exiting = true;

            singleInstance.ActivateRequested -= OnExternalActivateRequested;
            serverManager.UnexpectedExit -= OnServerUnexpectedExit;

            HideTrayIcon();

            if (mainWindow != null)
            {
                MainWindow windowToClose = mainWindow;
                mainWindow = null;
                windowToClose.FormClosed -= OnMainWindowClosed;
                if (!windowToClose.IsDisposed)
                {
                    windowToClose.AllowCloseAndExit();
                    windowToClose.Dispose();
                }
            }

            serverManager.Stop();
            serverManager.Dispose();
            ExitThread();
        }

        private void HideTrayIcon()
        {
            if (trayIcon != null)
            {
                trayIcon.Visible = false;
            }
        }

        private void MarshalToUi(Action action)
        {
            if (uiDispatcher.IsDisposed || !uiDispatcher.IsHandleCreated)
            {
                return;
            }
            try
            {
                uiDispatcher.BeginInvoke(action);
            }
            catch (InvalidOperationException)
            {
            }
        }

        private static string BuildTrayText(Uri uri)
        {
            string text = "Memory Hub (" + uri.Authority + ")";
            return text.Length <= 63 ? text : "Memory Hub";
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                HideTrayIcon();
                trayIcon.Dispose();
                trayMenu.Dispose();
                serverManager.Dispose();
                uiDispatcher.Dispose();
                if (largeIcon != null)
                {
                    largeIcon.Dispose();
                }
                if (smallIcon != null)
                {
                    smallIcon.Dispose();
                }
            }
            base.Dispose(disposing);
        }
    }
}
