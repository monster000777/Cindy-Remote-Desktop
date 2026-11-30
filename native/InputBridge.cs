using System;
using System.Runtime.InteropServices;
using System.Text;

internal static class InputBridge
{
    [StructLayout(LayoutKind.Sequential)]
    private struct Mouse { public int X, Y, Data; public uint Flags, Time; public IntPtr Extra; }
    [StructLayout(LayoutKind.Sequential)]
    private struct Key { public ushort Virtual, Scan; public uint Flags, Time; public IntPtr Extra; }
    [StructLayout(LayoutKind.Explicit)]
    private struct Payload
    {
        [FieldOffset(0)] public Mouse Mouse;
        [FieldOffset(0)] public Key Key;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct Input { public uint Kind; public Payload Value; }

    [DllImport("user32.dll", SetLastError = true)] private static extern uint SendInput(uint count, Input[] inputs, int size);
    [DllImport("user32.dll")] private static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] private static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern bool GetUserObjectInformation(IntPtr desktop, int index, StringBuilder value, uint bytes, out uint used);
    [DllImport("user32.dll")] private static extern bool CloseDesktop(IntPtr desktop);

    private static bool left, right;

    private static bool IsNormalDesktop()
    {
        var desktop = OpenInputDesktop(0, false, 1);
        if (desktop == IntPtr.Zero) return false;
        try {
            var name = new StringBuilder(128);
            uint used;
            return GetUserObjectInformation(desktop, 2, name, (uint)(name.Capacity * 2), out used) && name.ToString().Equals("Default", StringComparison.OrdinalIgnoreCase);
        } finally { CloseDesktop(desktop); }
    }

    private static void Send(params Input[] inputs)
    {
        if (SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(Input))) != inputs.Length) throw new InvalidOperationException();
    }

    private static Input MouseInput(uint flags, int x = 0, int y = 0, int data = 0)
    {
        return new Input { Value = new Payload { Mouse = new Mouse { X = x, Y = y, Data = data, Flags = flags } } };
    }

    private static Input KeyInput(ushort key, ushort scan, uint flags)
    {
        return new Input { Kind = 1, Value = new Payload { Key = new Key { Virtual = key, Scan = scan, Flags = flags } } };
    }

    private static void Release()
    {
        if (left) { Send(MouseInput(0x0004)); left = false; }
        if (right) { Send(MouseInput(0x0010)); right = false; }
    }

    private static void Run(string[] parts)
    {
        if (parts[0] == "R") { Release(); return; }
        if (!IsNormalDesktop()) throw new InvalidOperationException();
        int x, y, value;
        switch (parts[0]) {
            case "M": case "D": case "U":
                if (parts.Length != (parts[0] == "M" ? 3 : 4) || !Int32.TryParse(parts[1], out x) || !Int32.TryParse(parts[2], out y) || x < 0 || x > 65535 || y < 0 || y > 65535) return;
                if (parts[0] == "M") { Send(MouseInput(0x8001, x, y)); return; }
                if (!Int32.TryParse(parts[3], out value) || (value != 0 && value != 2)) return;
                if (parts[0] == "U" && !(value == 0 ? left : right)) return;
                if (parts[0] == "D") { if (value == 0) left = true; else right = true; }
                uint flags = parts[0] == "D" ? (value == 0 ? 0x0002u : 0x0008u) : (value == 0 ? 0x0004u : 0x0010u);
                Send(MouseInput(0x8001, x, y), MouseInput(flags));
                if (parts[0] == "U") { if (value == 0) left = false; else right = false; }
                return;
            case "W":
                if (parts.Length == 2 && Int32.TryParse(parts[1], out value) && value >= -1200 && value <= 1200) Send(MouseInput(0x0800, data: value));
                return;
            case "K":
                if (parts.Length != 2 || !Int32.TryParse(parts[1], out value) || Array.IndexOf(new int[] { 8, 9, 13, 27, 32, 33, 34, 35, 36, 37, 38, 39, 40, 46 }, value) < 0) return;
                uint extended = (value >= 33 && value <= 40) || value == 46 ? 1u : 0;
                Send(KeyInput((ushort)value, 0, extended), KeyInput((ushort)value, 0, extended | 2));
                return;
            case "T":
                if (parts.Length != 2) return;
                var bytes = Convert.FromBase64String(parts[1]);
                if (bytes.Length > 240 || bytes.Length == 0 || bytes.Length % 2 != 0) return;
                string text = Encoding.Unicode.GetString(bytes);
                var inputs = new Input[text.Length * 2];
                for (int index = 0; index < text.Length; index++) {
                    if (Char.IsControl(text[index])) return;
                    inputs[index * 2] = KeyInput(0, text[index], 4);
                    inputs[index * 2 + 1] = KeyInput(0, text[index], 6);
                }
                Send(inputs);
                return;
        }
    }

    private static int Main(string[] args)
    {
        if (args.Length == 1 && args[0] == "--self-test") {
            return Marshal.SizeOf(typeof(Input)) == 40 && Marshal.OffsetOf(typeof(Input), "Value").ToInt32() == 8 ? 0 : 1;
        }
        SetProcessDpiAwarenessContext(new IntPtr(-4));
        try {
            string line;
            while ((line = Console.ReadLine()) != null) {
                if (line.Length > 400) return 2;
                Run(line.Split(' '));
            }
            return 0;
        } catch { return 1; }
        finally { try { Release(); } catch {} }
    }
}
