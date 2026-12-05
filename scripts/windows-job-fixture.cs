// Native lifecycle probe for the fixed MXC fixture. Keep it outside product dispatch.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;

internal static class WindowsJobFixture
{
    private const uint KillOnClose = 0x2000;
    private const uint Suspended = 0x4;
    private const uint ExtendedStartupInfo = 0x80000;
    private const uint NoWindow = 0x08000000;
    private const uint UseStandardHandles = 0x100;
    private const int HandleList = 0x20002;
    private const int JobList = 0x2000D;
    private const int ChildProcessPolicy = 0x2000E;
    private const int ProcessChildProcessPolicy = 13;
    private const int JobMemory = 0x200;
    private const uint NoChildProcesses = 1;
    private const uint FixtureMemoryBytes = 512 * 1024 * 1024;
    private const uint ProcessQuery = 0x1000;
    private const uint ProcessQueryPolicy = 0x400;
    private const uint Synchronize = 0x00100000;
    private const uint JobQuery = 0x4;
    private const uint Timeout = 258;
    private const uint Infinite = 0xffffffff;
    private const uint GuardianBackstopMs = 10000;
    private const int JobExtendedLimitInformation = 9;
    private const int ErrorAlreadyExists = 183;
    private const string CodexPin = "FRAMER_PROBE_CODEX_SHA256";
    private const string NodePin = "FRAMER_PROBE_NODE_SHA256";
    private const string HelperPin = "FRAMER_PROBE_HELPER_SHA256";
    private const uint OpenExisting = 3;
    private const uint ShareRead = 1;
    private const uint ListDirectory = 1;
    private const uint GenericRead = 0x80000000;
    private const uint OpenReparsePoint = 0x00200000;
    private const uint BackupSemantics = 0x02000000;
    private const uint DirectoryAttribute = 0x10;
    private const uint ReparseAttribute = 0x400;
    private const string ProbeHash = "d2990142266ace7f4957cbd83e3e88dc04103493fc9f5107496741501c21e593";
    private const string RestrictedProbeHash = "5485e2cf822d24aaf2191f4b56987255b79e6945434cf14a856028d12f223f14";
    private const string BoundedProbeHash = "c4d0793d08395179af8b5832d63f9dea6d2da96a0339a21a9897da231967bb24";
    private const string BoundedNodeHash = "0d0f5e39f9f3d9587bc19f73eab3c2c9c4903fd02d6dbf9c853dd81b3d95fad4";
    private const string ProtectedTestHash = "596f690104020879a81f429692cdb7ce123be8668710b0d03d75a62c4329c8d0";
    private const string ProtectedBuildHash = "36ae78aa2b1fcb2614234752a9c7f7ab2e8261ccf4ace9aa0f3256edbffb4873";
    private const string ManagedInventoryProbeHash = "fc4d0922cb0654fd404cfb77de17669eba23337766a3aac3ee7d4f27d7225192";
    private const string ManagedInventoryTestHash = "7c1ddeb659687c6d445d4620a5d815c6870fc59263b9aecce83e6551b6d58636";
    private const string ProtectedPackageHash = "fa6944a20ca5e6fbaf98fd202eb8c7004d5b4ab786e36b9ed02ee31dbe196c9f";
    private static readonly IntPtr InvalidHandle = new IntPtr(-1);

    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits
    {
        internal long PerProcessUserTimeLimit;
        internal long PerJobUserTimeLimit;
        internal uint LimitFlags;
        internal UIntPtr MinimumWorkingSetSize;
        internal UIntPtr MaximumWorkingSetSize;
        internal uint ActiveProcessLimit;
        internal UIntPtr Affinity;
        internal uint PriorityClass;
        internal uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IoCounters
    {
        internal ulong ReadOperationCount;
        internal ulong WriteOperationCount;
        internal ulong OtherOperationCount;
        internal ulong ReadTransferCount;
        internal ulong WriteTransferCount;
        internal ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimits
    {
        internal BasicLimits BasicLimitInformation;
        internal IoCounters IoInfo;
        internal UIntPtr ProcessMemoryLimit;
        internal UIntPtr JobMemoryLimit;
        internal UIntPtr PeakProcessMemoryUsed;
        internal UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfo
    {
        internal uint Length;
        internal IntPtr Reserved;
        internal IntPtr Desktop;
        internal IntPtr Title;
        internal uint X;
        internal uint Y;
        internal uint XSize;
        internal uint YSize;
        internal uint XCountChars;
        internal uint YCountChars;
        internal uint FillAttribute;
        internal uint Flags;
        internal ushort ShowWindow;
        internal ushort ReservedSize;
        internal IntPtr ReservedBytes;
        internal IntPtr Input;
        internal IntPtr Output;
        internal IntPtr Error;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfoEx
    {
        internal StartupInfo Info;
        internal IntPtr Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInformation
    {
        internal IntPtr Process;
        internal IntPtr Thread;
        internal uint ProcessId;
        internal uint ThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SecurityAttributes
    {
        internal uint Length;
        internal IntPtr Descriptor;
        internal int Inherit;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FileAttributeTagInfo
    {
        internal uint Attributes;
        internal uint ReparseTag;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateJobObject(ref SecurityAttributes sa, string name);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr OpenJobObject(uint access, bool inherit, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits limits, uint length);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(IntPtr job, int kind, out ExtendedLimits limits, uint length, IntPtr written);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value,
        IntPtr size, IntPtr previous, IntPtr returnedSize);
    [DllImport("kernel32.dll")]
    private static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcess(string application, StringBuilder commandLine, IntPtr processAttributes,
        IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment, string directory,
        ref StartupInfoEx startup, out ProcessInformation process);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr process, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder path, ref uint length);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool assigned);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetProcessMitigationPolicy(IntPtr process, int policy, out uint value, IntPtr length);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr VirtualAlloc(IntPtr address, UIntPtr size, uint allocation, uint protection);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool VirtualFree(IntPtr address, UIntPtr size, uint freeType);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForMultipleObjects(uint count, IntPtr[] handles, bool waitAll, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetStdHandle(int number);
    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool DuplicateHandle(IntPtr sourceProcess, IntPtr sourceHandle, IntPtr targetProcess,
        out IntPtr targetHandle, uint access, bool inherit, uint options);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateFile(string name, uint access, uint share, IntPtr attributes, uint disposition,
        uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandleEx(IntPtr handle, int infoClass,
        out FileAttributeTagInfo info, uint size);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern uint GetDriveType(string path);

    private static void Require(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException(message);
    }

    private static void Win(bool result, string operation)
    {
        if (!result) throw new Win32Exception(Marshal.GetLastWin32Error(), operation);
    }

    private static void Close(IntPtr handle)
    {
        if (handle != IntPtr.Zero && handle != InvalidHandle) CloseHandle(handle);
    }

    private static IntPtr DuplicateStandard(IntPtr handle)
    {
        IntPtr current = GetCurrentProcess();
        IntPtr duplicate;
        Win(DuplicateHandle(current, handle, current, out duplicate, 0, true, 2), "Duplicate fixture stdio");
        return duplicate;
    }

    private static void Member(IntPtr process, IntPtr job)
    {
        bool member;
        Win(IsProcessInJob(process, job, out member), "Check fixture job membership");
        Require(member, "Restricted process is outside the fixture job.");
    }

    private static IntPtr CreatePrivateJob(string name, out int error)
    {
        using (WindowsIdentity identity = WindowsIdentity.GetCurrent())
        {
            Require(identity.User != null, "Cannot establish the fixture job owner SID.");
            // Protected DACL. The same host identity can observe the job, and LocalSystem
            // remains eligible for MXC service operations. No inherited or world access.
            string owner = identity.User.Value;
            var descriptor = new RawSecurityDescriptor("O:" + owner + "D:P(A;;GA;;;SY)" +
                (owner == "S-1-5-18" ? "" : "(A;;GA;;;" + owner + ")"));
            var bytes = new byte[descriptor.BinaryLength];
            descriptor.GetBinaryForm(bytes, 0);
            GCHandle pinned = GCHandle.Alloc(bytes, GCHandleType.Pinned);
            try
            {
                var attributes = new SecurityAttributes
                {
                    Length = (uint)Marshal.SizeOf(typeof(SecurityAttributes)),
                    Descriptor = pinned.AddrOfPinnedObject()
                };
                IntPtr job = CreateJobObject(ref attributes, name);
                error = Marshal.GetLastWin32Error();
                return job;
            }
            finally { pinned.Free(); }
        }
    }

    private static IntPtr OpenPinnedPath(string path, bool directory)
    {
        IntPtr handle = CreateFile(path, directory ? ListDirectory : GenericRead, ShareRead,
            IntPtr.Zero, OpenExisting, OpenReparsePoint | (directory ? BackupSemantics : 0), IntPtr.Zero);
        Win(handle != InvalidHandle, "Lock the fixture executable or its directory");
        try
        {
            FileAttributeTagInfo attributes;
            Win(GetFileInformationByHandleEx(handle, 9, out attributes, (uint)Marshal.SizeOf(typeof(FileAttributeTagInfo))),
                "Inspect pinned fixture path");
            Require((attributes.Attributes & ReparseAttribute) == 0 &&
                ((attributes.Attributes & DirectoryAttribute) != 0) == directory, "Unexpected executable path entry.");
            return handle;
        }
        catch { Close(handle); throw; }
    }

    private static void PinFile(string path, string expectedHash, List<IDisposable> locks)
    {
        string normalized = path.Replace('/', '\\');
        Require(String.Equals(Path.GetFullPath(normalized), normalized, StringComparison.Ordinal) &&
            normalized.IndexOf(':', 2) == -1, "Expected a canonical local executable path.");
        string root = Path.GetPathRoot(normalized);
        Require(GetDriveType(root) == 3, "Expected a fixed local executable volume.");
        string[] segments = normalized.Substring(root.Length).Split('\\');
        string current = root;
        for (int index = 0; index < segments.Length; index++)
        {
            string segment = segments[index];
            Require(segment.Length > 0 && !segment.EndsWith(".") && !segment.EndsWith(" "),
                "Invalid fixture executable path component.");
            current = Path.Combine(current, segment);
            bool directory = expectedHash == null || index < segments.Length - 1;
            var handle = new Microsoft.Win32.SafeHandles.SafeFileHandle(OpenPinnedPath(current, directory), true);
            locks.Add(handle);
            if (directory) continue;
            // Duplicate a non-inheritable read handle for hashing while retaining the
            // original file lock and ancestor locks until the job has stopped.
            IntPtr reader;
            Win(DuplicateHandle(GetCurrentProcess(), handle.DangerousGetHandle(), GetCurrentProcess(),
                out reader, 0, false, 2), "Duplicate pinned executable for hashing");
            using (var ownedReader = new Microsoft.Win32.SafeHandles.SafeFileHandle(reader, true))
            using (var file = new FileStream(ownedReader, FileAccess.Read))
            using (var sha = SHA256.Create())
            {
                string hashed = BitConverter.ToString(sha.ComputeHash(file)).Replace("-", "");
                Require(String.Equals(expectedHash, hashed, StringComparison.OrdinalIgnoreCase),
                    "Fixture executable does not match its trusted SHA-256 pin.");
            }
        }
    }

    private static bool NamedAbsoluteFile(string arg, string name)
    {
        return Regex.IsMatch(arg, @"\A[A-Za-z]:[\\/]") &&
            String.Equals(Path.GetFileName(arg), name, StringComparison.OrdinalIgnoreCase) && File.Exists(arg);
    }

    private static string ProfilePath(string name)
    {
        Require(Regex.IsMatch(name, @"\A[A-Za-z]:[\\/]") && !Regex.IsMatch(name, "[\\x00-\\x1f\\\"\\u007f]"),
            "Invalid fixture profile path.");
        return "\"" + name.Replace("\\", "\\\\") + "\"";
    }

    private static string HashText(string text)
    {
        using (var sha = SHA256.Create())
            return BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(text))).Replace("-", "");
    }

    private static void RequireCleanNodeEnvironment()
    {
        Require(Environment.GetEnvironmentVariable("NODE_OPTIONS") == null &&
            Environment.GetEnvironmentVariable("NODE_PATH") == null &&
            Environment.GetEnvironmentVariable("FRAMER_TEST_BUILD") == null,
            "Protected boot must start without environment overrides.");
    }

    private static void ValidateControl(string workspace, string sentinel, string outside, string address)
    {
        string parent = Path.GetDirectoryName(workspace);
        Require(Path.GetFileName(workspace) == "workspace" && parent != null &&
            Path.GetFileName(parent).StartsWith("framer-containment-probe-", StringComparison.Ordinal) &&
            sentinel == Path.Combine(parent, "invented-secret.txt") && outside == Path.Combine(parent, "outside.txt"),
            "Expected a disposable fixture directory.");
        int port;
        const string loopback = "http://127.0.0.1:";
        Require(address.StartsWith(loopback, StringComparison.Ordinal) &&
            Int32.TryParse(address.Substring(loopback.Length), NumberStyles.None, CultureInfo.InvariantCulture, out port) &&
            port > 0 && port <= 65535, "Expected the fixture loopback control.");
    }

    private static string ValidateFixture(string[] args, bool bounded, bool managed)
    {
        string helper = null;
        if (bounded)
        {
            Require(args.Length == (managed ? 27 : 26) && args[15] == "restricted-node" && args[16] == args[1],
                "Expected the fixed inner launcher.");
            helper = args[14];
            var normalized = new List<string>(args);
            if (managed)
            {
                Require(Regex.IsMatch(args[26], @"\A[a-f0-9]{64}\z"), "Missing exact managed candidate digest.");
                normalized.RemoveAt(26);
            }
            normalized.RemoveRange(14, 3);
            args = normalized.ToArray();
        }
        bool protectedFlags = args.Length == 23 && args[15] == "--preserve-symlinks" &&
            args[16] == "--preserve-symlinks-main";
        if (protectedFlags)
        {
            // The protected inputs and their ancestors are already checked for
            // reparse points and locked. Node need not traverse denied ancestors.
            var normalized = new List<string>(args);
            normalized.RemoveRange(15, 2);
            args = normalized.ToArray();
        }
        Require(args.Length == 21 && NamedAbsoluteFile(args[2], "codex.exe") &&
            args[3] == "-c" && args[4] == "windows.sandbox=mxc" && args[5] == "-c" &&
            args[7] == "sandbox" && args[8] == "--include-managed-config" &&
            args[9] == "--permission-profile" && args[10] == "framer_probe" && args[11] == "-C" &&
            args[13] == "--" && NamedAbsoluteFile(args[14], "node.exe") && args[15] == "-e",
            "Expected the fixed MXC fixture invocation.");
        string workspace = args[12];
        ValidateControl(workspace, args[17], args[18], args[19]);
        string parent = Path.GetDirectoryName(workspace);
        string protectedRoot = null;
        string digest = HashText(args[16]);
        if (String.Equals(digest, managed ? ManagedInventoryProbeHash : bounded ? BoundedProbeHash : RestrictedProbeHash,
            StringComparison.OrdinalIgnoreCase))
            protectedRoot = Path.Combine(parent, "protected");
        else
            Require(!bounded && String.Equals(digest, ProbeHash, StringComparison.OrdinalIgnoreCase),
                "Unexpected fixture worker bytes.");
        Require(protectedFlags == (protectedRoot != null), "Invalid restricted Node module resolution profile.");
        Require(!bounded || helper == Path.Combine(protectedRoot, "windows-job-fixture.exe"),
            "Unexpected inner launcher path.");
        string profile = "permissions.framer_probe={filesystem={\":minimal\"=\"read\"," +
            ProfilePath(Path.GetDirectoryName(args[14])) + "=\"read\"," + ProfilePath(workspace) + "=\"write\"," +
            (protectedRoot == null ? "" : ProfilePath(protectedRoot) + "=\"read\",") +
            ProfilePath(args[17]) + "=\"deny\"},network={enabled=false}}";
        Require(args[6] == profile, "Expected the minimal MXC fixture profile.");
        Require(Array.IndexOf(new[] { "cancel", "broker-crash", "broker-stall", "output-overflow",
            "launcher-stop", "delayed-launcher-stop" }, args[20]) >= 0 ||
            (protectedRoot != null && args[20] == "no-release") || (bounded && args[20] == "bounded-check") ||
            (managed && args[20] == "managed-inventory"),
            "Invalid fixture stop trigger.");
        Require(!bounded || args[20] == (managed ? "managed-inventory" : "bounded-check"),
            "Expected the fixed bounded qualification case.");
        if (protectedRoot != null) RequireCleanNodeEnvironment();
        return protectedRoot;
    }

    // Encode the Microsoft argv quoting rules for CreateProcessW, with no shell.
    private static string Quote(string arg)
    {
        var output = new StringBuilder("\"");
        int slashes = 0;
        foreach (char character in arg)
        {
            if (character == '\\') { slashes++; continue; }
            if (character == '"') output.Append('\\', slashes + 1);
            output.Append('\\', slashes).Append(character);
            slashes = 0;
        }
        return output.Append('\\', slashes * 2).Append('"').ToString();
    }

    private static int Launch(string[] args, bool bounded)
    {
        bool managed = bounded && args.Length == 27 && args[25] == "managed-inventory";
        string protectedRoot = ValidateFixture(args, bounded, managed);
        string codexHash = Environment.GetEnvironmentVariable(CodexPin);
        string nodeHash = Environment.GetEnvironmentVariable(NodePin);
        string helperHash = Environment.GetEnvironmentVariable(HelperPin);
        Require(Regex.IsMatch(codexHash ?? "", @"\A[a-fA-F0-9]{64}\z") &&
            Regex.IsMatch(nodeHash ?? "", @"\A[a-fA-F0-9]{64}\z"), "Both trusted fixture executable SHA-256 pins are required.");
        Environment.SetEnvironmentVariable(CodexPin, null);
        Environment.SetEnvironmentVariable(NodePin, null);
        Environment.SetEnvironmentVariable(HelperPin, null);
        var executableLocks = new List<IDisposable>();
        IntPtr job = IntPtr.Zero;
        try
        {
            PinFile(args[2], codexHash, executableLocks);
            PinFile(args[bounded ? 17 : 14], nodeHash, executableLocks);
            if (bounded)
            {
                Require(String.Equals(nodeHash, BoundedNodeHash, StringComparison.OrdinalIgnoreCase),
                    "Unexpected runtime identity for the bounded qualification.");
                Require(Regex.IsMatch(helperHash ?? "", @"\A[a-fA-F0-9]{64}\z"), "A trusted inner launcher pin is required.");
                using (var current = System.Diagnostics.Process.GetCurrentProcess())
                    PinFile(current.MainModule.FileName, helperHash, executableLocks);
                PinFile(args[14], helperHash, executableLocks);
            }
            if (protectedRoot != null)
            {
                PinFile(args[12], null, executableLocks);
                PinFile(Path.Combine(protectedRoot, "package.json"), ProtectedPackageHash, executableLocks);
                if (managed)
                {
                    PinFile(Path.Combine(protectedRoot, "managed-inventory-protected.cjs"), ManagedInventoryTestHash, executableLocks);
                    PinFile(Path.Combine(protectedRoot, "provider-inventory.cjs"), args[26], executableLocks);
                }
                else
                {
                    PinFile(Path.Combine(protectedRoot, @"tests\antigravity-evidence.cjs"), ProtectedTestHash, executableLocks);
                    PinFile(Path.Combine(protectedRoot, @"dist\v2\runtime\antigravity-evidence.js"), ProtectedBuildHash, executableLocks);
                }
            }
            int jobError;
            job = CreatePrivateJob(args[1], out jobError);
            if (job == IntPtr.Zero) throw new Win32Exception(jobError, "Create fixture job");
            Require(jobError != ErrorAlreadyExists, "Fixture job name already exists.");
            var limits = new ExtendedLimits();
            limits.BasicLimitInformation.LimitFlags = KillOnClose | (bounded ? JobMemory : 0u);
            if (bounded) limits.JobMemoryLimit = new UIntPtr(FixtureMemoryBytes);
            Win(SetInformationJobObject(job, JobExtendedLimitInformation, ref limits,
                (uint)Marshal.SizeOf(typeof(ExtendedLimits))), "Configure fixture job");
            return LaunchSuspended(args, 2, job);
        }
        finally
        {
            Close(job);
            for (int index = executableLocks.Count - 1; index >= 0; index--) executableLocks[index].Dispose();
        }
    }

    private static void RequireJobLimits(IntPtr job)
    {
        ExtendedLimits limits;
        Win(QueryInformationJobObject(job, JobExtendedLimitInformation, out limits,
            (uint)Marshal.SizeOf(typeof(ExtendedLimits)), IntPtr.Zero), "Read fixture job limits");
        Require(limits.BasicLimitInformation.LimitFlags == (KillOnClose | JobMemory) &&
            limits.JobMemoryLimit.ToUInt64() == FixtureMemoryBytes, "Unexpected bounded job policy.");
    }

    private static void PinLeaf(string path, string expectedHash, List<IDisposable> locks)
    {
        var pinned = new Microsoft.Win32.SafeHandles.SafeFileHandle(OpenPinnedPath(path, false), true);
        locks.Add(pinned);
        IntPtr reader;
        Win(DuplicateHandle(GetCurrentProcess(), pinned.DangerousGetHandle(), GetCurrentProcess(),
            out reader, 0, false, 2), "Duplicate bounded file pin");
        using (var readHandle = new Microsoft.Win32.SafeHandles.SafeFileHandle(reader, true))
        using (var file = new FileStream(readHandle, FileAccess.Read))
        using (var sha = SHA256.Create())
        {
            string hash = BitConverter.ToString(sha.ComputeHash(file)).Replace("-", "");
            Require(String.Equals(hash, expectedHash, StringComparison.OrdinalIgnoreCase), "Unexpected bounded file identity.");
        }
    }

    private static int LaunchRestrictedNode(string[] args)
    {
        bool managed = args.Length == 12 && args[10] == "managed-inventory";
        Require((managed || (args.Length == 11 && args[10] == "bounded-check")) && NamedAbsoluteFile(args[2], "node.exe") &&
            args[3] == "--preserve-symlinks" && args[4] == "--preserve-symlinks-main" && args[5] == "-e" &&
            String.Equals(HashText(args[6]), managed ? ManagedInventoryProbeHash : BoundedProbeHash, StringComparison.OrdinalIgnoreCase),
            "Unexpected restricted Node invocation.");
        Require(!managed || Regex.IsMatch(args[11], @"\A[a-f0-9]{64}\z"), "Missing managed candidate digest.");
        RequireCleanNodeEnvironment();
        string workspace = Directory.GetCurrentDirectory();
        ValidateControl(workspace, args[7], args[8], args[9]);
        string protectedRoot = Path.Combine(Path.GetDirectoryName(workspace), "protected");
        // The restricted side never receives a job handle. The host watcher
        // verifies the exact named outer job and its limits before test release.
        Member(GetCurrentProcess(), IntPtr.Zero);
        var locks = new List<IDisposable>();
        try
        {
            PinLeaf(args[2], BoundedNodeHash, locks);
            PinLeaf(Path.Combine(protectedRoot, "package.json"), ProtectedPackageHash, locks);
            if (managed)
            {
                PinLeaf(Path.Combine(protectedRoot, "managed-inventory-protected.cjs"), ManagedInventoryTestHash, locks);
                PinLeaf(Path.Combine(protectedRoot, "provider-inventory.cjs"), args[11], locks);
            }
            else
            {
                PinLeaf(Path.Combine(protectedRoot, @"tests\antigravity-evidence.cjs"), ProtectedTestHash, locks);
                PinLeaf(Path.Combine(protectedRoot, @"dist\v2\runtime\antigravity-evidence.js"), ProtectedBuildHash, locks);
            }
            ProveMemoryDenial();
            return LaunchSuspended(args, 2, IntPtr.Zero);
        }
        finally
        {
            for (int index = locks.Count - 1; index >= 0; index--) locks[index].Dispose();
        }
    }

    private static void ProveMemoryDenial()
    {
        IntPtr control = VirtualAlloc(IntPtr.Zero, new UIntPtr(4096), 0x3000, 4);
        Win(control != IntPtr.Zero, "Commit one page within the fixture memory budget");
        Win(VirtualFree(control, UIntPtr.Zero, 0x8000), "Release fixture memory control");
        IntPtr allocation = VirtualAlloc(IntPtr.Zero, new UIntPtr(FixtureMemoryBytes + 64 * 1024 * 1024), 0x3000, 4);
        int error = Marshal.GetLastWin32Error();
        if (allocation != IntPtr.Zero)
        {
            VirtualFree(allocation, UIntPtr.Zero, 0x8000);
            throw new InvalidOperationException("Expected the OS to deny the fixed over-budget memory request.");
        }
        Require(error == 1455 || error == 8, "Unexpected error from the fixed job memory limit probe.");
        Console.Error.WriteLine("Windows job fixture: over-budget memory denied");
    }

    private static int LaunchSuspended(string[] args, int command, IntPtr job)
    {
        bool restrictedNode = job == IntPtr.Zero;
        IntPtr attributes = IntPtr.Zero;
        IntPtr stdioList = IntPtr.Zero;
        IntPtr jobList = IntPtr.Zero;
        IntPtr input = IntPtr.Zero;
        var childHandles = new IntPtr[3];
        ProcessInformation child = new ProcessInformation();
        bool initialized = false;
        bool resumed = false;
        try
        {
            if (!restrictedNode)
            {
                input = CreateFile("NUL", 0x80000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
                Win(input != InvalidHandle, "Open fixture stdin");
            }
            childHandles[0] = DuplicateStandard(restrictedNode ? GetStdHandle(-10) : input);
            childHandles[1] = DuplicateStandard(GetStdHandle(-11));
            childHandles[2] = DuplicateStandard(GetStdHandle(-12));
            stdioList = Marshal.AllocHGlobal(IntPtr.Size * childHandles.Length);
            Marshal.Copy(childHandles, 0, stdioList, childHandles.Length);
            jobList = Marshal.AllocHGlobal(IntPtr.Size);
            Marshal.WriteIntPtr(jobList, restrictedNode ? new IntPtr(NoChildProcesses) : job);
            IntPtr size = IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref size);
            Require(size.ToInt64() > 0, "Unable to size fixture startup attributes.");
            attributes = Marshal.AllocHGlobal(size);
            Win(InitializeProcThreadAttributeList(attributes, 2, 0, ref size), "Initialize fixture startup attributes");
            initialized = true;
            Win(UpdateProcThreadAttribute(attributes, 0, new IntPtr(HandleList), stdioList,
                new IntPtr(IntPtr.Size * childHandles.Length), IntPtr.Zero, IntPtr.Zero), "Restrict fixture handle inheritance");
            Win(UpdateProcThreadAttribute(attributes, 0, new IntPtr(restrictedNode ? ChildProcessPolicy : JobList), jobList,
                new IntPtr(restrictedNode ? sizeof(uint) : IntPtr.Size), IntPtr.Zero, IntPtr.Zero),
                "Require fixture creation-time process policy");

            var startup = new StartupInfoEx();
            startup.Info.Length = (uint)Marshal.SizeOf(typeof(StartupInfoEx));
            startup.Info.Flags = UseStandardHandles;
            startup.Info.Input = childHandles[0];
            startup.Info.Output = childHandles[1];
            startup.Info.Error = childHandles[2];
            startup.Attributes = attributes;
            var commandLine = new StringBuilder(Quote(args[command]));
            for (int index = command + 1; index < args.Length; index++)
                commandLine.Append(' ').Append(Quote(args[index]));
            Win(CreateProcess(args[command], commandLine, IntPtr.Zero, IntPtr.Zero, true,
                Suspended | (restrictedNode ? 0u : NoWindow) | ExtendedStartupInfo, IntPtr.Zero, null, ref startup, out child),
                "Create suspended launcher in fixture job");
            Member(child.Process, job);
            if (restrictedNode) RequireChildRestriction(child.Process);
            uint suspendCount = ResumeThread(child.Thread);
            Win(suspendCount != Infinite, "Resume fixture launcher");
            Require(suspendCount == 1, "Unexpected launcher suspend count.");
            resumed = true;
            foreach (IntPtr handle in childHandles) Close(handle);
            Array.Clear(childHandles, 0, childHandles.Length);
            uint wait = WaitForSingleObject(child.Process, GuardianBackstopMs);
            if (wait == Timeout) return 124;
            Win(wait == 0, "Wait for fixture launcher");
            uint exitCode;
            Win(GetExitCodeProcess(child.Process, out exitCode), "Read fixture launcher exit");
            if (restrictedNode && exitCode != 0)
                Console.Error.WriteLine("Windows job fixture: restricted Node exit 0x" + exitCode.ToString("X8"));
            return unchecked((int)exitCode);
        }
        finally
        {
            if (!resumed && child.Process != IntPtr.Zero) TerminateProcess(child.Process, 1);
            Close(child.Process);
            Close(child.Thread);
            foreach (IntPtr handle in childHandles) Close(handle);
            Close(input);
            if (initialized) DeleteProcThreadAttributeList(attributes);
            if (attributes != IntPtr.Zero) Marshal.FreeHGlobal(attributes);
            if (stdioList != IntPtr.Zero) Marshal.FreeHGlobal(stdioList);
            if (jobList != IntPtr.Zero) Marshal.FreeHGlobal(jobList);
        }
    }

    private static void RequireChildRestriction(IntPtr process)
    {
        uint policy;
        Win(GetProcessMitigationPolicy(process, ProcessChildProcessPolicy, out policy, new IntPtr(sizeof(uint))),
            "Read restricted Node process policy");
        Require((policy & NoChildProcesses) != 0, "Node does not deny child processes.");
    }

    private static int Inspect(string[] args, bool watch)
    {
        Require(args.Length >= 3 && args.Length <= 18, "Supply one to sixteen fixture process IDs.");
        IntPtr job = IntPtr.Zero;
        bool bounded = args[0] == "watch-bounded";
        bool verifyImage = bounded || args[0] == "watch-node";
        int offset = bounded ? 4 : verifyImage ? 3 : 2;
        Require(!verifyImage || (args.Length == offset + 2 && NamedAbsoluteFile(args[2], "node.exe") &&
            (!bounded || NamedAbsoluteFile(args[3], "windows-job-fixture.exe"))),
            "Expected the verified Node image path and two process IDs.");
        var processes = new IntPtr[args.Length - offset];
        var seen = new System.Collections.Generic.HashSet<uint>();
        try
        {
            job = OpenJobObject(JobQuery, false, args[1]);
            Win(job != IntPtr.Zero, "Open fixture job for membership query");
            if (bounded) RequireJobLimits(job);
            for (int index = 0; index < processes.Length; index++)
            {
                uint pid;
                Require(UInt32.TryParse(args[index + offset], NumberStyles.None, CultureInfo.InvariantCulture, out pid) && pid > 0,
                    "Invalid fixture process ID.");
                Require(seen.Add(pid), "Duplicate fixture process ID.");
                uint query = ProcessQuery | (bounded && index == 0 ? ProcessQueryPolicy : 0u);
                processes[index] = OpenProcess(query | Synchronize, false, pid);
                Win(processes[index] != IntPtr.Zero, "Open fixture process for query");
                Member(processes[index], job);
                if (verifyImage)
                {
                    var image = new StringBuilder(32768);
                    uint capacity = (uint)image.Capacity;
                    Win(QueryFullProcessImageName(processes[index], 0, image, ref capacity), "Query restricted Node image");
                    string expected = args[bounded && index == 1 ? 3 : 2].Replace('/', '\\');
                    Require(String.Equals(image.ToString(), expected, StringComparison.OrdinalIgnoreCase),
                        "Unexpected restricted process image.");
                    if (bounded && index == 0) RequireChildRestriction(processes[index]);
                }
                Require(WaitForSingleObject(processes[index], 0) == Timeout, "Fixture process is no longer running.");
            }
            Close(job);
            job = IntPtr.Zero;
            if (!watch) return 0;
            Console.WriteLine("READY");
            Console.Out.Flush();
            Require(WaitForMultipleObjects((uint)processes.Length, processes, true, 12000) == 0,
                "Verified fixture process handles did not all signal.");
            Console.WriteLine("EXIT");
            return 0;
        }
        finally
        {
            Close(job);
            foreach (IntPtr process in processes) Close(process);
        }
    }

    public static int Main(string[] args)
    {
        try
        {
            Require(args.Length >= 3 && Regex.IsMatch(args[1], @"\Aframer-probe-[a-fA-F0-9-]{32,36}\z"),
                "Supply a unique framer-probe job name.");
            Guid jobId;
            Require(Guid.TryParse(args[1].Substring("framer-probe-".Length), out jobId), "Invalid fixture job identity.");
            if (args[0] == "restricted-node") return LaunchRestrictedNode(args);
            if (args[0] == "launch" || args[0] == "launch-bounded") return Launch(args, args[0] == "launch-bounded");
            if (args[0] == "inspect" || args[0] == "watch" || args[0] == "watch-node" || args[0] == "watch-bounded")
                return Inspect(args, args[0] != "inspect");
            throw new InvalidOperationException("Unknown fixture operation.");
        }
        catch (Exception error)
        {
            var native = error as Win32Exception;
            Console.Error.WriteLine("Windows job fixture: " + error.Message +
                (native == null ? "" : " (Win32 " + native.NativeErrorCode + ")"));
            return 1;
        }
    }
}
