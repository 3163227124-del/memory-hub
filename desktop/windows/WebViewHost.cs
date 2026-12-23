using System;
using System.IO;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace MemoryHub.Desktop
{
    internal interface IBrowserHost : IDisposable
    {
        Control View { get; }
        void Initialize(
            Uri targetUri,
            Action<string> onTitleChanged,
            Action<string> onWindowCommand,
            Action onReadyForWindowState,
            Action<string> onFatalFailure);
        void SendWindowState(bool isMaximized);
        void SetSurfaceColor(System.Drawing.Color color);
        void FocusContent();
    }

    internal static class WebViewHostFactory
    {
        internal static bool IsRuntimeAvailable(string webView2Dir, out string reason)
        {
            reason = null;
            if (!Directory.Exists(webView2Dir) ||
                !File.Exists(Path.Combine(webView2Dir, "Microsoft.Web.WebView2.Core.dll")) ||
                !File.Exists(Path.Combine(webView2Dir, "Microsoft.Web.WebView2.WinForms.dll")) ||
                !File.Exists(Path.Combine(webView2Dir, "WebView2Loader.dll")))
            {
                reason = "未找到内置 WebView2 组件文件。";
                return false;
            }

            try
            {
                return ProbeRuntimeVersion(webView2Dir, out reason);
            }
            catch (FileNotFoundException)
            {
                reason = "无法加载 WebView2 组件文件。";
                return false;
            }
            catch (DllNotFoundException)
            {
                reason = "无法加载 WebView2Loader.dll。";
                return false;
            }
            catch (BadImageFormatException)
            {
                reason = "WebView2 组件架构与 x64 进程不匹配。";
                return false;
            }
            catch (TypeLoadException)
            {
                reason = "WebView2 组件版本不兼容。";
                return false;
            }
            catch (COMException)
            {
                reason = "WebView2 运行时调用失败。";
                return false;
            }
        }

        [MethodImpl(MethodImplOptions.NoInlining)]
        private static bool ProbeRuntimeVersion(string webView2Dir, out string reason)
        {
            CoreWebView2Environment.SetLoaderDllFolderPath(webView2Dir);
            try
            {
                string version = CoreWebView2Environment.GetAvailableBrowserVersionString();
                if (string.IsNullOrEmpty(version))
                {
                    reason = "未检测到 Microsoft Edge WebView2 运行时。";
                    return false;
                }
                reason = null;
                return true;
            }
            catch (WebView2RuntimeNotFoundException)
            {
                reason = "未检测到 Microsoft Edge WebView2 运行时。";
                return false;
            }
        }

        [MethodImpl(MethodImplOptions.NoInlining)]
        internal static IBrowserHost Create(string appRoot)
        {
            return new WebView2Host(appRoot);
        }
    }

    internal sealed class WebView2Host : IBrowserHost
    {
        private readonly string appRoot;
        private readonly WebView2 webView;
        private CoreWebView2Environment webViewEnvironment;
        private Uri allowedUri;
        private Action<string> onTitleChanged;
        private Action<string> onWindowCommand;
        private Action onReadyForWindowState;
        private Action<string> onFatalFailure;
        private bool disposed;
        private int renderCrashCount;

        internal WebView2Host(string appRoot)
        {
            this.appRoot = Path.GetFullPath(appRoot);
            webView = new WebView2();
            webView.Dock = DockStyle.Fill;
            webView.DefaultBackgroundColor = MainWindow.GetThemeSurfaceColor(NativeMethods.IsSystemDarkMode());
        }

        public Control View
        {
            get { return webView; }
        }

        public async void Initialize(
            Uri targetUri,
            Action<string> titleChangedHandler,
            Action<string> windowCommandHandler,
            Action readyForWindowStateHandler,
            Action<string> fatalFailureHandler)
        {
            allowedUri = targetUri;
            onTitleChanged = titleChangedHandler;
            onWindowCommand = windowCommandHandler;
            onReadyForWindowState = readyForWindowStateHandler;
            onFatalFailure = fatalFailureHandler;

            try
            {
                string userDataFolder = ResolveUserDataFolder(appRoot);
                Directory.CreateDirectory(userDataFolder);
                CoreWebView2Environment environment = await CoreWebView2Environment.CreateAsync(null, userDataFolder, null);
                if (disposed || webView.IsDisposed)
                {
                    return;
                }
                webViewEnvironment = environment;

                await webView.EnsureCoreWebView2Async(environment);
                if (disposed || webView.IsDisposed)
                {
                    return;
                }

                ConfigureCoreWebView2(webView.CoreWebView2);
                await webView.CoreWebView2.AddScriptToExecuteOnDocumentCreatedAsync(BuildDesktopInitScript(allowedUri));
                if (disposed || webView.IsDisposed || webView.CoreWebView2 == null)
                {
                    return;
                }

                webView.CoreWebView2.Navigate(allowedUri.AbsoluteUri);
            }
            catch (Exception ex)
            {
                if (!disposed && onFatalFailure != null)
                {
                    onFatalFailure("无法初始化 WebView2 视图。" + ex.Message);
                }
            }
        }

        public void SendWindowState(bool isMaximized)
        {
            if (disposed || webView.IsDisposed || webView.CoreWebView2 == null)
            {
                return;
            }
            if (!IsAllowedOrigin(webView.CoreWebView2.Source))
            {
                return;
            }
            try
            {
                webView.CoreWebView2.PostWebMessageAsString(isMaximized ? "maximized" : "restored");
            }
            catch (InvalidOperationException)
            {
            }
            catch (COMException)
            {
            }
        }

        public void SetSurfaceColor(System.Drawing.Color color)
        {
            if (!disposed && !webView.IsDisposed)
            {
                webView.DefaultBackgroundColor = color;
            }
        }

        public void FocusContent()
        {
            if (!disposed && !webView.IsDisposed && webView.CanFocus)
            {
                webView.Focus();
            }
        }

        private void ConfigureCoreWebView2(CoreWebView2 core)
        {
            CoreWebView2Settings settings = core.Settings;
            settings.AreDefaultContextMenusEnabled = true;
            settings.AreBrowserAcceleratorKeysEnabled = true;
            settings.AreDevToolsEnabled = false;
            settings.IsStatusBarEnabled = false;
            settings.IsZoomControlEnabled = true;
            settings.IsGeneralAutofillEnabled = false;
            settings.IsPasswordAutosaveEnabled = false;
            settings.IsSwipeNavigationEnabled = false;
            settings.IsBuiltInErrorPageEnabled = true;
            settings.IsNonClientRegionSupportEnabled = true;

            core.NavigationStarting += OnNavigationStarting;
            core.NavigationCompleted += OnNavigationCompleted;
            core.FrameNavigationStarting += OnFrameNavigationStarting;
            core.NewWindowRequested += OnNewWindowRequested;
            core.PermissionRequested += OnPermissionRequested;
            core.DocumentTitleChanged += OnDocumentTitleChanged;
            core.WebMessageReceived += OnWebMessageReceived;
            core.ProcessFailed += OnProcessFailed;
            core.DownloadStarting += OnDownloadStarting;
            core.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All);
            core.WebResourceRequested += OnWebResourceRequested;
        }

        private void OnNavigationStarting(object sender, CoreWebView2NavigationStartingEventArgs e)
        {
            if (IsAllowedNavigation(e.Uri))
            {
                return;
            }
            e.Cancel = true;
        }

        private void OnNavigationCompleted(object sender, CoreWebView2NavigationCompletedEventArgs e)
        {
            if (disposed || !e.IsSuccess || webView.CoreWebView2 == null)
            {
                return;
            }
            if (IsAllowedOrigin(webView.CoreWebView2.Source) && onReadyForWindowState != null)
            {
                onReadyForWindowState();
            }
        }

        private void OnFrameNavigationStarting(object sender, CoreWebView2NavigationStartingEventArgs e)
        {
            if (IsAllowedNavigation(e.Uri))
            {
                return;
            }
            e.Cancel = true;
        }

        private void OnNewWindowRequested(object sender, CoreWebView2NewWindowRequestedEventArgs e)
        {
            e.Handled = true;
            if (e.IsUserInitiated && IsAllowedOrigin(e.Uri) && !disposed && webView.CoreWebView2 != null)
            {
                webView.CoreWebView2.Navigate(e.Uri);
            }
        }

        private void OnPermissionRequested(object sender, CoreWebView2PermissionRequestedEventArgs e)
        {
            if (IsAllowedOrigin(e.Uri) && e.PermissionKind == CoreWebView2PermissionKind.ClipboardRead)
            {
                e.State = CoreWebView2PermissionState.Allow;
                return;
            }

            if (!IsAllowedOrigin(e.Uri))
            {
                e.State = CoreWebView2PermissionState.Deny;
            }
        }

        private void OnDocumentTitleChanged(object sender, object e)
        {
            if (disposed || webView.CoreWebView2 == null || onTitleChanged == null)
            {
                return;
            }
            string title = webView.CoreWebView2.DocumentTitle;
            onTitleChanged(string.IsNullOrWhiteSpace(title) ? "Memory Hub" : title.Trim());
        }

        private void OnWebMessageReceived(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            if (disposed || !IsAllowedOrigin(e.Source))
            {
                return;
            }

            string command;
            try
            {
                command = e.TryGetWebMessageAsString();
            }
            catch (ArgumentException)
            {
                return;
            }

            if (string.IsNullOrEmpty(command) || onWindowCommand == null)
            {
                return;
            }

            switch (command)
            {
                case "minimize":
                case "maximize":
                case "close":
                case "drag":
                case "menu":
                    onWindowCommand(command);
                    break;
            }
        }

        private void OnDownloadStarting(object sender, CoreWebView2DownloadStartingEventArgs e)
        {
            e.Cancel = false;
            e.Handled = false;
        }

        private void OnWebResourceRequested(object sender, CoreWebView2WebResourceRequestedEventArgs e)
        {
            if (disposed || webViewEnvironment == null || e.Request == null)
            {
                return;
            }

            Uri candidate;
            if (!Uri.TryCreate(e.Request.Uri, UriKind.Absolute, out candidate))
            {
                return;
            }

            string scheme = candidate.Scheme;
            bool isNetworkScheme =
                string.Equals(scheme, "http", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(scheme, "https", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(scheme, "ws", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(scheme, "wss", StringComparison.OrdinalIgnoreCase);
            if (!isNetworkScheme)
            {
                return;
            }

            bool sameLocalOrigin =
                (string.Equals(scheme, "http", StringComparison.OrdinalIgnoreCase) ||
                 string.Equals(scheme, "ws", StringComparison.OrdinalIgnoreCase)) &&
                string.Equals(candidate.Host, "127.0.0.1", StringComparison.Ordinal) &&
                allowedUri != null &&
                candidate.Port == allowedUri.Port &&
                string.IsNullOrEmpty(candidate.UserInfo);
            if (sameLocalOrigin)
            {
                return;
            }

            e.Response = webViewEnvironment.CreateWebResourceResponse(null, 403, "Forbidden", "Content-Type: text/plain");
        }

        private void OnProcessFailed(object sender, CoreWebView2ProcessFailedEventArgs e)
        {
            if (disposed)
            {
                return;
            }

            if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.BrowserProcessExited)
            {
                if (onFatalFailure != null)
                {
                    onFatalFailure("WebView2 浏览器进程已退出。");
                }
                return;
            }

            if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited)
            {
                renderCrashCount++;
                if (renderCrashCount <= 1 && webView.CoreWebView2 != null && allowedUri != null)
                {
                    webView.CoreWebView2.Navigate(allowedUri.AbsoluteUri);
                }
                else if (onFatalFailure != null)
                {
                    onFatalFailure("页面渲染进程连续异常退出。");
                }
            }
        }

        private bool IsAllowedNavigation(string uriString)
        {
            if (string.Equals(uriString, "about:blank", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
            return IsAllowedOrigin(uriString);
        }

        private bool IsAllowedOrigin(string uriString)
        {
            if (allowedUri == null || string.IsNullOrEmpty(uriString))
            {
                return false;
            }

            Uri candidate;
            if (!Uri.TryCreate(uriString, UriKind.Absolute, out candidate))
            {
                return false;
            }

            return string.Equals(candidate.Scheme, "http", StringComparison.OrdinalIgnoreCase) &&
                   string.Equals(candidate.Host, "127.0.0.1", StringComparison.Ordinal) &&
                   candidate.Port == allowedUri.Port &&
                   string.IsNullOrEmpty(candidate.UserInfo);
        }

        private static string BuildDesktopInitScript(Uri originUri)
        {
            string origin = originUri.GetLeftPart(UriPartial.Authority);
            string escapedOrigin = origin.Replace("\\", "\\\\").Replace("'", "\\'");
            return "(function () {\n" +
                "  try {\n" +
                "    if (window.top !== window.self) return;\n" +
                "    if (window.location.origin !== '" + escapedOrigin + "') return;\n" +
                "    window.memoryHubDesktop = true;\n" +
                "    function applyDesktopFlag() {\n" +
                "      if (document.documentElement) {\n" +
                "        document.documentElement.dataset.desktop = 'windows';\n" +
                "        return true;\n" +
                "      }\n" +
                "      return false;\n" +
                "    }\n" +
                "    if (!applyDesktopFlag()) {\n" +
                "      var observer = new MutationObserver(function () {\n" +
                "        if (applyDesktopFlag()) observer.disconnect();\n" +
                "      });\n" +
                "      observer.observe(document, { childList: true });\n" +
                "      document.addEventListener('DOMContentLoaded', function () {\n" +
                "        applyDesktopFlag();\n" +
                "        observer.disconnect();\n" +
                "      }, { once: true });\n" +
                "    }\n" +
                "  } catch (e) {}\n" +
                "})();";
        }

        private static string ResolveUserDataFolder(string rootPath)
        {
            string localAppData = Environment.GetEnvironmentVariable("LOCALAPPDATA");
            if (string.IsNullOrWhiteSpace(localAppData) || !Path.IsPathRooted(localAppData))
            {
                localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            }

            string normalized = rootPath.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar).ToLowerInvariant();
            using (SHA256 sha = SHA256.Create())
            {
                byte[] digest = sha.ComputeHash(Encoding.UTF8.GetBytes(normalized));
                StringBuilder suffix = new StringBuilder(12);
                for (int i = 0; i < 6; i++)
                {
                    suffix.Append(digest[i].ToString("x2"));
                }
                return Path.Combine(localAppData, "Memory Hub", "WebView2", suffix.ToString());
            }
        }

        public void Dispose()
        {
            if (disposed)
            {
                return;
            }
            disposed = true;

            if (webView.CoreWebView2 != null)
            {
                webView.CoreWebView2.NavigationStarting -= OnNavigationStarting;
                webView.CoreWebView2.NavigationCompleted -= OnNavigationCompleted;
                webView.CoreWebView2.FrameNavigationStarting -= OnFrameNavigationStarting;
                webView.CoreWebView2.NewWindowRequested -= OnNewWindowRequested;
                webView.CoreWebView2.PermissionRequested -= OnPermissionRequested;
                webView.CoreWebView2.DocumentTitleChanged -= OnDocumentTitleChanged;
                webView.CoreWebView2.WebMessageReceived -= OnWebMessageReceived;
                webView.CoreWebView2.WebResourceRequested -= OnWebResourceRequested;
                webView.CoreWebView2.ProcessFailed -= OnProcessFailed;
                webView.CoreWebView2.DownloadStarting -= OnDownloadStarting;
            }

            webView.Dispose();
        }
    }
}
