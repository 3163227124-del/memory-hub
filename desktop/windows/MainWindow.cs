using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;

namespace MemoryHub.Desktop
{
    internal sealed class MainWindow : Form
    {
        private static readonly Color LightSurfaceColor = Color.White;
        private static readonly Color DarkSurfaceColor = Color.FromArgb(0x1B, 0x1C, 0x1F);

        private readonly IBrowserHost browserHost;
        private readonly Uri targetUri;
        private readonly Icon largeWindowIcon;
        private readonly Icon smallWindowIcon;
        private readonly Action<string> onWebViewFailure;
        private readonly Action onHiddenToTray;
        private FormWindowState lastNonMinimizedState = FormWindowState.Normal;
        private bool? lastReportedMaximized;
        private bool boundsApplied;
        private bool allowClose;
        private bool initialized;
        private bool isDarkMode;
        private int topResizeGrip;

        internal MainWindow(
            IBrowserHost browserHost,
            Uri targetUri,
            Icon largeWindowIcon,
            Icon smallWindowIcon,
            Action onHiddenToTray,
            Action<string> onWebViewFailure)
        {
            this.browserHost = browserHost;
            this.targetUri = targetUri;
            this.largeWindowIcon = largeWindowIcon;
            this.smallWindowIcon = smallWindowIcon;
            this.onHiddenToTray = onHiddenToTray;
            this.onWebViewFailure = onWebViewFailure;

            Text = "Memory Hub";
            AutoScaleMode = AutoScaleMode.Dpi;
            FormBorderStyle = FormBorderStyle.Sizable;
            MinimizeBox = true;
            MaximizeBox = true;
            ShowInTaskbar = true;
            StartPosition = FormStartPosition.CenterScreen;
            KeyPreview = false;
            isDarkMode = NativeMethods.IsSystemDarkMode();
            BackColor = GetThemeSurfaceColor(isDarkMode);

            if (largeWindowIcon != null)
            {
                Icon = largeWindowIcon;
            }

            Controls.Add(browserHost.View);
        }

        internal static Color GetThemeSurfaceColor(bool darkMode)
        {
            return darkMode ? DarkSurfaceColor : LightSurfaceColor;
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            ApplyNativeWindowIcons();
            UpdateTopResizeGrip(NativeMethods.GetWindowDpiSafe(Handle, DeviceDpi));
            NativeMethods.ApplyFramelessDwmEffects(Handle, isDarkMode);
            if (!boundsApplied)
            {
                boundsApplied = true;
                ApplyInitialBounds();
                CenterToScreen();
            }
            UpdateResizePadding();
            NativeMethods.SetWindowPos(
                Handle,
                IntPtr.Zero,
                0,
                0,
                0,
                0,
                NativeMethods.SWP_FRAMECHANGED |
                NativeMethods.SWP_NOMOVE |
                NativeMethods.SWP_NOSIZE |
                NativeMethods.SWP_NOZORDER |
                NativeMethods.SWP_NOACTIVATE);
        }

        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);
            if (!initialized)
            {
                initialized = true;
                browserHost.Initialize(
                    targetUri,
                    OnDocumentTitleChanged,
                    OnWindowCommandReceived,
                    OnBrowserReadyForWindowState,
                    OnBrowserFatalFailure);
            }
            browserHost.FocusContent();
        }

        protected override void OnResize(EventArgs e)
        {
            base.OnResize(e);
            if (WindowState == FormWindowState.Normal || WindowState == FormWindowState.Maximized)
            {
                lastNonMinimizedState = WindowState;
                UpdateResizePadding();
                NotifyWindowStateIfChanged(WindowState == FormWindowState.Maximized, false);
            }
        }

        protected override void OnDpiChanged(DpiChangedEventArgs e)
        {
            base.OnDpiChanged(e);
            ApplyMinimumSize(e.DeviceDpiNew);
            UpdateTopResizeGrip(e.DeviceDpiNew);
            UpdateResizePadding();
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == NativeMethods.WM_NCCALCSIZE && m.WParam != IntPtr.Zero)
            {
                HandleNonClientCalcSize(ref m);
                return;
            }

            if (m.Msg == NativeMethods.WM_NCHITTEST)
            {
                if (!NativeMethods.IsZoomed(Handle))
                {
                    int hit = HitTestTopResizeBorder(m.LParam);
                    if (hit != 0)
                    {
                        m.Result = new IntPtr(hit);
                        return;
                    }
                }
            }

            if (m.Msg == NativeMethods.WM_SETTINGCHANGE)
            {
                base.WndProc(ref m);
                HandleSettingChange(m.LParam);
                return;
            }

            base.WndProc(ref m);
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (!allowClose && e.CloseReason == CloseReason.UserClosing)
            {
                e.Cancel = true;
                HideToTray();
                return;
            }
            base.OnFormClosing(e);
        }

        private void HandleNonClientCalcSize(ref Message m)
        {
            NativeMethods.NCCALCSIZE_PARAMS ncParams = (NativeMethods.NCCALCSIZE_PARAMS)Marshal.PtrToStructure(
                m.LParam, typeof(NativeMethods.NCCALCSIZE_PARAMS));

            int frameX;
            int frameY;
            NativeMethods.GetResizeFrameThickness(Handle, DeviceDpi, out frameX, out frameY);

            if (NativeMethods.IsZoomed(Handle))
            {
                ncParams.Rect0.Left += frameX;
                ncParams.Rect0.Right -= frameX;
                ncParams.Rect0.Top += frameY;
                ncParams.Rect0.Bottom -= frameY;
                ClampRectToWorkArea(ref ncParams.Rect0);
            }
            else
            {
                ncParams.Rect0.Left += frameX;
                ncParams.Rect0.Right -= frameX;
                ncParams.Rect0.Bottom -= frameY;
            }

            Marshal.StructureToPtr(ncParams, m.LParam, false);
            m.Result = IntPtr.Zero;
        }

        private void ClampRectToWorkArea(ref NativeMethods.RECT rect)
        {
            IntPtr monitor = NativeMethods.MonitorFromWindow(Handle, NativeMethods.MONITOR_DEFAULTTONEAREST);
            if (monitor == IntPtr.Zero)
            {
                return;
            }

            NativeMethods.MONITORINFO monitorInfo = new NativeMethods.MONITORINFO();
            monitorInfo.Size = Marshal.SizeOf(typeof(NativeMethods.MONITORINFO));
            if (!NativeMethods.GetMonitorInfo(monitor, ref monitorInfo))
            {
                return;
            }

            if (rect.Left < monitorInfo.Work.Left)
            {
                rect.Left = monitorInfo.Work.Left;
            }
            if (rect.Top < monitorInfo.Work.Top)
            {
                rect.Top = monitorInfo.Work.Top;
            }
            if (rect.Right > monitorInfo.Work.Right)
            {
                rect.Right = monitorInfo.Work.Right;
            }
            if (rect.Bottom > monitorInfo.Work.Bottom)
            {
                rect.Bottom = monitorInfo.Work.Bottom;
            }
        }

        private int HitTestTopResizeBorder(IntPtr lParam)
        {
            if (topResizeGrip <= 0)
            {
                return 0;
            }

            int screenX = NativeMethods.SignedLowWord(lParam);
            int screenY = NativeMethods.SignedHighWord(lParam);
            Point clientPt = PointToClient(new Point(screenX, screenY));
            if (clientPt.Y < 0 || clientPt.Y >= topResizeGrip)
            {
                return 0;
            }

            int dpi = NativeMethods.GetWindowDpiSafe(Handle, DeviceDpi);
            int cornerWidth = ScaleByDpi(12, dpi);
            if (clientPt.X < cornerWidth)
            {
                return NativeMethods.HTTOPLEFT;
            }
            if (clientPt.X >= ClientSize.Width - cornerWidth)
            {
                return NativeMethods.HTTOPRIGHT;
            }
            return NativeMethods.HTTOP;
        }

        private void HandleSettingChange(IntPtr lParam)
        {
            if (lParam == IntPtr.Zero)
            {
                return;
            }
            string area = Marshal.PtrToStringAuto(lParam);
            if (!string.Equals(area, "ImmersiveColorSet", StringComparison.OrdinalIgnoreCase))
            {
                return;
            }
            bool newDark = NativeMethods.IsSystemDarkMode();
            if (newDark == isDarkMode)
            {
                return;
            }
            isDarkMode = newDark;
            Color surface = GetThemeSurfaceColor(isDarkMode);
            BackColor = surface;
            browserHost.SetSurfaceColor(surface);
            NativeMethods.ApplyDarkModeAttribute(Handle, isDarkMode);
        }

        private void OnWindowCommandReceived(string command)
        {
            if (IsDisposed || !IsHandleCreated)
            {
                return;
            }
            try
            {
                BeginInvoke(new Action<string>(ExecuteWindowCommand), command);
            }
            catch (InvalidOperationException)
            {
            }
        }

        private void ExecuteWindowCommand(string command)
        {
            if (IsDisposed || !IsHandleCreated || allowClose)
            {
                return;
            }

            switch (command)
            {
                case "minimize":
                    WindowState = FormWindowState.Minimized;
                    break;
                case "maximize":
                    WindowState = (WindowState == FormWindowState.Maximized)
                        ? FormWindowState.Normal
                        : FormWindowState.Maximized;
                    break;
                case "close":
                    HideToTray();
                    break;
                case "drag":
                    BeginNativeCaptionDrag();
                    break;
                case "menu":
                    ShowNativeSystemMenu();
                    break;
            }
        }

        private void BeginNativeCaptionDrag()
        {
            if (NativeMethods.GetAsyncKeyState(NativeMethods.VK_LBUTTON) >= 0)
            {
                return;
            }
            NativeMethods.POINT cursor;
            if (!NativeMethods.GetCursorPos(out cursor))
            {
                return;
            }
            NativeMethods.ReleaseCapture();
            NativeMethods.PostMessage(
                Handle,
                NativeMethods.WM_NCLBUTTONDOWN,
                new IntPtr(NativeMethods.HTCAPTION),
                NativeMethods.MakePointLParam(cursor.X, cursor.Y));
        }

        private void ShowNativeSystemMenu()
        {
            IntPtr menu = NativeMethods.GetSystemMenu(Handle, false);
            if (menu == IntPtr.Zero)
            {
                return;
            }

            bool maximized = WindowState == FormWindowState.Maximized;
            NativeMethods.EnableMenuItem(
                menu, NativeMethods.SC_RESTORE, NativeMethods.MF_BYCOMMAND | (maximized ? NativeMethods.MF_ENABLED : NativeMethods.MF_GRAYED));
            NativeMethods.EnableMenuItem(
                menu, NativeMethods.SC_MOVE, NativeMethods.MF_BYCOMMAND | (maximized ? NativeMethods.MF_GRAYED : NativeMethods.MF_ENABLED));
            NativeMethods.EnableMenuItem(
                menu, NativeMethods.SC_SIZE, NativeMethods.MF_BYCOMMAND | (maximized ? NativeMethods.MF_GRAYED : NativeMethods.MF_ENABLED));
            NativeMethods.EnableMenuItem(
                menu, NativeMethods.SC_MINIMIZE, NativeMethods.MF_BYCOMMAND | NativeMethods.MF_ENABLED);
            NativeMethods.EnableMenuItem(
                menu, NativeMethods.SC_MAXIMIZE, NativeMethods.MF_BYCOMMAND | (maximized ? NativeMethods.MF_GRAYED : NativeMethods.MF_ENABLED));
            NativeMethods.EnableMenuItem(
                menu, NativeMethods.SC_CLOSE, NativeMethods.MF_BYCOMMAND | NativeMethods.MF_ENABLED);

            NativeMethods.POINT cursor;
            if (!NativeMethods.GetCursorPos(out cursor))
            {
                return;
            }

            NativeMethods.SetForegroundWindow(Handle);
            uint selected = NativeMethods.TrackPopupMenuEx(
                menu,
                NativeMethods.TPM_RETURNCMD | NativeMethods.TPM_LEFTBUTTON | NativeMethods.TPM_RIGHTBUTTON,
                cursor.X,
                cursor.Y,
                Handle,
                IntPtr.Zero);
            if (selected != 0)
            {
                NativeMethods.PostMessage(Handle, NativeMethods.WM_SYSCOMMAND, new IntPtr((int)selected), IntPtr.Zero);
            }
        }

        private void HideToTray()
        {
            if (WindowState == FormWindowState.Normal || WindowState == FormWindowState.Maximized)
            {
                lastNonMinimizedState = WindowState;
            }
            Hide();
            if (onHiddenToTray != null)
            {
                onHiddenToTray();
            }
        }

        private void OnBrowserReadyForWindowState()
        {
            NotifyWindowStateIfChanged(WindowState == FormWindowState.Maximized, true);
        }

        private void NotifyWindowStateIfChanged(bool isMaximized, bool force)
        {
            if (!force && lastReportedMaximized.HasValue && lastReportedMaximized.Value == isMaximized)
            {
                return;
            }
            lastReportedMaximized = isMaximized;
            browserHost.SendWindowState(isMaximized);
        }

        internal void AllowCloseAndExit()
        {
            allowClose = true;
            Close();
        }

        internal void RestoreAndFocus()
        {
            if (!Visible)
            {
                Show();
            }

            if (WindowState == FormWindowState.Minimized)
            {
                WindowState = lastNonMinimizedState;
            }

            if (NativeMethods.IsIconic(Handle))
            {
                NativeMethods.ShowWindow(Handle, NativeMethods.SW_RESTORE);
            }

            if (NativeMethods.GetForegroundWindow() != Handle)
            {
                bool wasTopMost = TopMost;
                TopMost = true;
                TopMost = wasTopMost;
            }

            BringToFront();
            Activate();
            NativeMethods.SetForegroundWindow(Handle);
            browserHost.FocusContent();
        }

        private void OnDocumentTitleChanged(string title)
        {
            if (!IsDisposed)
            {
                Text = title;
            }
        }

        private void OnBrowserFatalFailure(string message)
        {
            if (!IsDisposed && !allowClose && onWebViewFailure != null)
            {
                onWebViewFailure(message);
            }
        }

        private void ApplyInitialBounds()
        {
            int dpi = NativeMethods.GetWindowDpiSafe(Handle, DeviceDpi);
            ApplyMinimumSize(dpi);

            Rectangle workingArea = Screen.PrimaryScreen != null
                ? Screen.PrimaryScreen.WorkingArea
                : new Rectangle(0, 0, 1280, 800);

            int desiredWidth = ScaleByDpi(1280, dpi);
            int desiredHeight = ScaleByDpi(820, dpi);
            int maxWidth = Math.Max(MinimumSize.Width, (workingArea.Width * 9) / 10);
            int maxHeight = Math.Max(MinimumSize.Height, (workingArea.Height * 9) / 10);

            Size = new Size(Math.Min(desiredWidth, maxWidth), Math.Min(desiredHeight, maxHeight));
        }

        private void ApplyMinimumSize(int dpi)
        {
            MinimumSize = new Size(ScaleByDpi(720, dpi), ScaleByDpi(520, dpi));
        }

        private void UpdateTopResizeGrip(int dpi)
        {
            topResizeGrip = Math.Max(4, ScaleByDpi(4, dpi));
        }

        private void UpdateResizePadding()
        {
            if (!IsHandleCreated)
            {
                return;
            }
            Padding desired = NativeMethods.IsZoomed(Handle)
                ? Padding.Empty
                : new Padding(0, topResizeGrip, 0, 0);
            if (Padding != desired)
            {
                Padding = desired;
            }
        }

        private static int ScaleByDpi(int logicalPixels, int dpi)
        {
            return (int)Math.Round(logicalPixels * (dpi / 96.0));
        }

        private void ApplyNativeWindowIcons()
        {
            if (largeWindowIcon != null)
            {
                NativeMethods.SendMessage(Handle, NativeMethods.WM_SETICON, NativeMethods.ICON_BIG, largeWindowIcon.Handle);
            }
            if (smallWindowIcon != null)
            {
                NativeMethods.SendMessage(Handle, NativeMethods.WM_SETICON, NativeMethods.ICON_SMALL, smallWindowIcon.Handle);
            }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                browserHost.Dispose();
            }
            base.Dispose(disposing);
        }
    }
}
