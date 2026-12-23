using System;
using System.Drawing;
using System.Runtime.InteropServices;
using Microsoft.Win32;

namespace MemoryHub.Desktop
{
    internal static class NativeMethods
    {
        internal const int ASFW_ANY = -1;
        internal const int SW_RESTORE = 9;
        internal const int SW_SHOW = 5;
        internal const int WM_SETICON = 0x0080;
        internal const int WM_SETTINGCHANGE = 0x001A;
        internal const int WM_NCCALCSIZE = 0x0083;
        internal const int WM_NCHITTEST = 0x0084;
        internal const int WM_NCLBUTTONDOWN = 0x00A1;
        internal const int WM_SYSCOMMAND = 0x0112;
        internal const int HTCAPTION = 2;
        internal const int HTTOP = 12;
        internal const int HTTOPLEFT = 13;
        internal const int HTTOPRIGHT = 14;
        internal const int VK_LBUTTON = 0x01;
        internal const uint SC_SIZE = 0xF000;
        internal const uint SC_MOVE = 0xF010;
        internal const uint SC_MINIMIZE = 0xF020;
        internal const uint SC_MAXIMIZE = 0xF030;
        internal const uint SC_CLOSE = 0xF060;
        internal const uint SC_RESTORE = 0xF120;
        internal const uint MF_BYCOMMAND = 0x00000000;
        internal const uint MF_ENABLED = 0x00000000;
        internal const uint MF_GRAYED = 0x00000001;
        internal const uint TPM_LEFTBUTTON = 0x0000;
        internal const uint TPM_RIGHTBUTTON = 0x0002;
        internal const uint TPM_RETURNCMD = 0x0100;
        internal const uint SWP_NOSIZE = 0x0001;
        internal const uint SWP_NOMOVE = 0x0002;
        internal const uint SWP_NOZORDER = 0x0004;
        internal const uint SWP_NOACTIVATE = 0x0010;
        internal const uint SWP_FRAMECHANGED = 0x0020;
        internal const uint MONITOR_DEFAULTTONEAREST = 2;
        internal const int DWMWA_USE_IMMERSIVE_DARK_MODE_BEFORE_20H1 = 19;
        internal const int DWMWA_USE_IMMERSIVE_DARK_MODE = 20;
        internal const int DWMWA_WINDOW_CORNER_PREFERENCE = 33;
        internal const int DWMWCP_ROUND = 2;
        internal static readonly IntPtr ICON_SMALL = IntPtr.Zero;
        internal static readonly IntPtr ICON_BIG = new IntPtr(1);
        internal const int SM_CXICON = 11;
        internal const int SM_CYICON = 12;
        internal const int SM_CXFRAME = 32;
        internal const int SM_CYFRAME = 33;
        internal const int SM_CXSMICON = 49;
        internal const int SM_CYSMICON = 50;
        internal const int SM_CXPADDEDBORDER = 92;
        internal const uint IMAGE_ICON = 1;
        internal const uint LR_DEFAULTCOLOR = 0x00000000;
        internal const int JobObjectExtendedLimitInformation = 9;
        internal const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
        private static readonly IntPtr DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = new IntPtr(-4);
        private static readonly IntPtr IDI_APPLICATION = new IntPtr(32512);

        [StructLayout(LayoutKind.Sequential)]
        internal struct POINT
        {
            public int X;
            public int Y;
        }

        [StructLayout(LayoutKind.Sequential)]
        internal struct RECT
        {
            public int Left;
            public int Top;
            public int Right;
            public int Bottom;
        }

        [StructLayout(LayoutKind.Sequential)]
        internal struct NCCALCSIZE_PARAMS
        {
            public RECT Rect0;
            public RECT Rect1;
            public RECT Rect2;
            public IntPtr WindowPos;
        }

        [StructLayout(LayoutKind.Sequential)]
        internal struct MARGINS
        {
            public int LeftWidth;
            public int RightWidth;
            public int TopHeight;
            public int BottomHeight;
        }

        [StructLayout(LayoutKind.Sequential)]
        internal struct MONITORINFO
        {
            public int Size;
            public RECT Monitor;
            public RECT Work;
            public uint Flags;
        }

        [StructLayout(LayoutKind.Sequential)]
        internal struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        internal struct IO_COUNTERS
        {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        internal struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        internal static extern IntPtr CreateJobObject(IntPtr jobAttributes, string name);

        [DllImport("kernel32.dll", SetLastError = true)]
        internal static extern bool SetInformationJobObject(
            IntPtr jobHandle,
            int infoType,
            IntPtr jobObjectInfo,
            uint jobObjectInfoLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        internal static extern bool AssignProcessToJobObject(IntPtr jobHandle, IntPtr processHandle);

        [DllImport("kernel32.dll", SetLastError = true)]
        internal static extern bool TerminateJobObject(IntPtr jobHandle, uint exitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        internal static extern bool CloseHandle(IntPtr handle);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        private static extern IntPtr GetModuleHandle(string moduleName);

        [DllImport("user32.dll")]
        internal static extern bool AllowSetForegroundWindow(int processId);

        [DllImport("user32.dll")]
        internal static extern bool SetForegroundWindow(IntPtr windowHandle);

        [DllImport("user32.dll")]
        internal static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        internal static extern bool IsIconic(IntPtr windowHandle);

        [DllImport("user32.dll")]
        internal static extern bool IsZoomed(IntPtr windowHandle);

        [DllImport("user32.dll")]
        internal static extern bool ShowWindow(IntPtr windowHandle, int showCommand);

        [DllImport("user32.dll")]
        internal static extern bool SetWindowPos(
            IntPtr windowHandle,
            IntPtr insertAfter,
            int x,
            int y,
            int cx,
            int cy,
            uint flags);

        [DllImport("user32.dll")]
        internal static extern bool ReleaseCapture();

        [DllImport("user32.dll")]
        internal static extern bool GetCursorPos(out POINT point);

        [DllImport("user32.dll")]
        internal static extern short GetAsyncKeyState(int virtualKey);

        [DllImport("user32.dll")]
        internal static extern IntPtr GetSystemMenu(IntPtr windowHandle, bool revert);

        [DllImport("user32.dll")]
        internal static extern bool EnableMenuItem(IntPtr menuHandle, uint itemId, uint enableFlags);

        [DllImport("user32.dll")]
        internal static extern uint TrackPopupMenuEx(
            IntPtr menuHandle,
            uint flags,
            int x,
            int y,
            IntPtr windowHandle,
            IntPtr tpmParams);

        [DllImport("user32.dll", CharSet = CharSet.Auto)]
        internal static extern IntPtr SendMessage(IntPtr windowHandle, int message, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll", CharSet = CharSet.Auto)]
        internal static extern bool PostMessage(IntPtr windowHandle, int message, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll")]
        internal static extern IntPtr MonitorFromWindow(IntPtr windowHandle, uint flags);

        [DllImport("user32.dll", CharSet = CharSet.Auto)]
        internal static extern bool GetMonitorInfo(IntPtr monitorHandle, ref MONITORINFO monitorInfo);

        [DllImport("user32.dll")]
        private static extern int GetSystemMetrics(int index);

        [DllImport("user32.dll")]
        private static extern int GetSystemMetricsForDpi(int index, uint dpi);

        [DllImport("user32.dll")]
        private static extern uint GetDpiForWindow(IntPtr windowHandle);

        [DllImport("dwmapi.dll")]
        private static extern int DwmExtendFrameIntoClientArea(IntPtr windowHandle, ref MARGINS margins);

        [DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr windowHandle, int attribute, ref int value, int size);

        [DllImport("user32.dll")]
        private static extern bool SetProcessDpiAwarenessContext(IntPtr value);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern IntPtr LoadImage(
            IntPtr instanceHandle,
            IntPtr name,
            uint type,
            int width,
            int height,
            uint loadFlags);

        [DllImport("user32.dll", SetLastError = true)]
        internal static extern bool DestroyIcon(IntPtr iconHandle);

        [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
        private static extern uint ExtractIconEx(
            string fileName,
            int iconIndex,
            IntPtr[] largeIcons,
            IntPtr[] smallIcons,
            uint count);

        internal static void TryEnablePerMonitorV2Dpi()
        {
            try
            {
                SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            }
            catch (DllNotFoundException)
            {
            }
            catch (EntryPointNotFoundException)
            {
            }
        }

        internal static int GetWindowDpiSafe(IntPtr windowHandle, int fallbackDpi)
        {
            try
            {
                uint dpi = GetDpiForWindow(windowHandle);
                if (dpi > 0)
                {
                    return (int)dpi;
                }
            }
            catch (DllNotFoundException)
            {
            }
            catch (EntryPointNotFoundException)
            {
            }
            return fallbackDpi > 0 ? fallbackDpi : 96;
        }

        internal static void GetResizeFrameThickness(IntPtr windowHandle, int fallbackDpi, out int frameX, out int frameY)
        {
            int dpi = GetWindowDpiSafe(windowHandle, fallbackDpi);
            try
            {
                int padded = GetSystemMetricsForDpi(SM_CXPADDEDBORDER, (uint)dpi);
                frameX = GetSystemMetricsForDpi(SM_CXFRAME, (uint)dpi) + padded;
                frameY = GetSystemMetricsForDpi(SM_CYFRAME, (uint)dpi) + padded;
            }
            catch (DllNotFoundException)
            {
                int padded = GetSystemMetrics(SM_CXPADDEDBORDER);
                frameX = GetSystemMetrics(SM_CXFRAME) + padded;
                frameY = GetSystemMetrics(SM_CYFRAME) + padded;
            }
            catch (EntryPointNotFoundException)
            {
                int padded = GetSystemMetrics(SM_CXPADDEDBORDER);
                frameX = GetSystemMetrics(SM_CXFRAME) + padded;
                frameY = GetSystemMetrics(SM_CYFRAME) + padded;
            }
        }

        internal static void ApplyFramelessDwmEffects(IntPtr windowHandle, bool useDarkMode)
        {
            try
            {
                MARGINS margins = new MARGINS();
                margins.LeftWidth = 0;
                margins.RightWidth = 0;
                margins.TopHeight = 1;
                margins.BottomHeight = 0;
                DwmExtendFrameIntoClientArea(windowHandle, ref margins);
            }
            catch (DllNotFoundException)
            {
            }

            ApplyDarkModeAttribute(windowHandle, useDarkMode);

            try
            {
                int cornerPreference = DWMWCP_ROUND;
                DwmSetWindowAttribute(windowHandle, DWMWA_WINDOW_CORNER_PREFERENCE, ref cornerPreference, sizeof(int));
            }
            catch (DllNotFoundException)
            {
            }
        }

        internal static void ApplyDarkModeAttribute(IntPtr windowHandle, bool useDarkMode)
        {
            int enabled = useDarkMode ? 1 : 0;
            try
            {
                int hr = DwmSetWindowAttribute(windowHandle, DWMWA_USE_IMMERSIVE_DARK_MODE, ref enabled, sizeof(int));
                if (hr != 0)
                {
                    DwmSetWindowAttribute(windowHandle, DWMWA_USE_IMMERSIVE_DARK_MODE_BEFORE_20H1, ref enabled, sizeof(int));
                }
            }
            catch (DllNotFoundException)
            {
            }
        }

        internal static bool IsSystemDarkMode()
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(
                    @"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize", false))
                {
                    if (key != null)
                    {
                        object raw = key.GetValue("AppsUseLightTheme");
                        if (raw is int)
                        {
                            return ((int)raw) == 0;
                        }
                    }
                }
            }
            catch (Exception)
            {
            }
            return false;
        }

        internal static IntPtr MakePointLParam(int x, int y)
        {
            int packed = ((y & 0xFFFF) << 16) | (x & 0xFFFF);
            return new IntPtr(packed);
        }

        internal static int SignedLowWord(IntPtr value)
        {
            return (short)((long)value & 0xFFFF);
        }

        internal static int SignedHighWord(IntPtr value)
        {
            return (short)(((long)value >> 16) & 0xFFFF);
        }

        internal static IntPtr CreateKillOnCloseJob()
        {
            IntPtr job = CreateJobObject(IntPtr.Zero, null);
            if (job == IntPtr.Zero)
            {
                return IntPtr.Zero;
            }

            JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            int length = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
            IntPtr buffer = Marshal.AllocHGlobal(length);
            try
            {
                Marshal.StructureToPtr(info, buffer, false);
                if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, buffer, (uint)length))
                {
                    CloseHandle(job);
                    return IntPtr.Zero;
                }
            }
            finally
            {
                Marshal.FreeHGlobal(buffer);
            }
            return job;
        }

        internal static void LoadExecutableIcons(string executablePath, out Icon largeIcon, out Icon smallIcon)
        {
            int bigWidth = GetSystemMetrics(SM_CXICON);
            int bigHeight = GetSystemMetrics(SM_CYICON);
            int smallWidth = GetSystemMetrics(SM_CXSMICON);
            int smallHeight = GetSystemMetrics(SM_CYSMICON);

            IntPtr module = GetModuleHandle(null);
            IntPtr bigHandle = LoadImage(module, IDI_APPLICATION, IMAGE_ICON, bigWidth, bigHeight, LR_DEFAULTCOLOR);
            IntPtr smallHandle = LoadImage(module, IDI_APPLICATION, IMAGE_ICON, smallWidth, smallHeight, LR_DEFAULTCOLOR);

            if (bigHandle == IntPtr.Zero || smallHandle == IntPtr.Zero)
            {
                IntPtr[] extractedLarge = new IntPtr[1];
                IntPtr[] extractedSmall = new IntPtr[1];
                uint count = ExtractIconEx(executablePath, 0, extractedLarge, extractedSmall, 1);
                if (count > 0)
                {
                    if (bigHandle == IntPtr.Zero)
                    {
                        bigHandle = extractedLarge[0];
                    }
                    else if (extractedLarge[0] != IntPtr.Zero)
                    {
                        DestroyIcon(extractedLarge[0]);
                    }

                    if (smallHandle == IntPtr.Zero)
                    {
                        smallHandle = extractedSmall[0];
                    }
                    else if (extractedSmall[0] != IntPtr.Zero)
                    {
                        DestroyIcon(extractedSmall[0]);
                    }
                }
            }

            largeIcon = CloneAndDestroy(bigHandle);
            smallIcon = CloneAndDestroy(smallHandle);

            if (largeIcon == null || smallIcon == null)
            {
                Icon associated = Icon.ExtractAssociatedIcon(executablePath);
                if (associated != null)
                {
                    if (largeIcon == null)
                    {
                        largeIcon = (Icon)associated.Clone();
                    }
                    if (smallIcon == null)
                    {
                        smallIcon = new Icon(associated, new Size(smallWidth > 0 ? smallWidth : 16, smallHeight > 0 ? smallHeight : 16));
                    }
                    associated.Dispose();
                }
            }
        }

        private static Icon CloneAndDestroy(IntPtr handle)
        {
            if (handle == IntPtr.Zero)
            {
                return null;
            }
            try
            {
                using (Icon temp = Icon.FromHandle(handle))
                {
                    return (Icon)temp.Clone();
                }
            }
            finally
            {
                DestroyIcon(handle);
            }
        }
    }
}
