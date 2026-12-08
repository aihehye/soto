using System;
using System.Collections.Generic;
using System.IO;
using WisperFlowHelper;

internal static class WindowsHotkeys
{
    private static readonly HashSet<int> Down = new HashSet<int>();

    public static void Main()
    {
        var output = new StringWriter();
        var stdout = Console.Out;
        Console.SetOut(output);

        Press(NativeMethods.VK_LWIN);
        Down.Remove(NativeMethods.VK_LWIN); // Windows released Win without delivering key-up to the hook.
        Press(NativeMethods.VK_LCONTROL);
        Press('C');
        Release('C');
        Release(NativeMethods.VK_LCONTROL);
        ExpectEvents(output);

        Press(NativeMethods.VK_RCONTROL);
        Press(NativeMethods.VK_RWIN);
        Press(NativeMethods.VK_RWIN); // A repeat must not start another recording.
        Release(NativeMethods.VK_RWIN);
        Release(NativeMethods.VK_RCONTROL);
        ExpectEvents(output, "ptt-down", "ptt-up");

        Press(NativeMethods.VK_LWIN);
        Press(NativeMethods.VK_LCONTROL);
        Release(NativeMethods.VK_LCONTROL);
        Release(NativeMethods.VK_LWIN);
        ExpectEvents(output, "ptt-down", "ptt-up");

        Press(NativeMethods.VK_LCONTROL);
        Down.Remove(NativeMethods.VK_LCONTROL);
        Press(NativeMethods.VK_RWIN);
        Release(NativeMethods.VK_RWIN);
        ExpectEvents(output);

        Press(NativeMethods.VK_LCONTROL);
        Program.ProcessKeyboardEvent(NativeMethods.VK_LWIN, true, true, Down.Contains);
        Down.Add(NativeMethods.VK_LWIN);
        Press('V');
        Release('V');
        Down.Remove(NativeMethods.VK_LWIN);
        Release(NativeMethods.VK_LCONTROL);
        ExpectEvents(output);

        Press(NativeMethods.VK_LWIN);
        Press(NativeMethods.VK_LCONTROL);
        Down.Remove(NativeMethods.VK_LWIN);
        Press('C');
        Release('C');
        Release(NativeMethods.VK_LCONTROL);
        ExpectEvents(output, "ptt-down", "ptt-other-key");

        Press(NativeMethods.VK_LCONTROL);
        Press(NativeMethods.VK_LWIN);
        Press(NativeMethods.VK_SPACE);
        Release(NativeMethods.VK_SPACE);
        Release(NativeMethods.VK_LWIN);
        Release(NativeMethods.VK_LCONTROL);
        ExpectEvents(output, "ptt-down", "hands-free-pressed");

        Console.SetOut(stdout);
        Console.WriteLine("Windows hotkey sequences passed.");
    }

    private static void Press(int vk)
    {
        Program.ProcessKeyboardEvent(vk, true, false, Down.Contains);
        Down.Add(vk);
    }

    private static void Release(int vk)
    {
        Program.ProcessKeyboardEvent(vk, false, false, Down.Contains);
        Down.Remove(vk);
    }

    private static void ExpectEvents(StringWriter output, params string[] expected)
    {
        var actual = output.ToString().Trim();
        var expectedLines = Array.ConvertAll(expected, name => "{\"event\":\"" + name + "\"}");
        if (actual != string.Join(Environment.NewLine, expectedLines))
        {
            throw new InvalidOperationException("Expected events [" + string.Join(", ", expected) + "] but saw: " + actual);
        }
        output.GetStringBuilder().Clear();
    }
}
