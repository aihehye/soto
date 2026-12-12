using System;
using System.Collections.Generic;
using System.IO;
using SotoHelper;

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
        bool spaceDownSwallowed = Press(NativeMethods.VK_SPACE);
        bool spaceRepeatSwallowed = Press(NativeMethods.VK_SPACE);
        bool spaceUpSwallowed = Release(NativeMethods.VK_SPACE);
        Release(NativeMethods.VK_LCONTROL);
        Release(NativeMethods.VK_LWIN);
        ExpectTrue(spaceDownSwallowed && spaceRepeatSwallowed && spaceUpSwallowed, "Ctrl+Win+Space must swallow Space down/repeat/up");
        ExpectTrue(_winMaskCount > 0, "Ctrl+Win+Space must mask the Windows Start Menu");
        ExpectEvents(output, "ptt-down", "hands-free-pressed");

        // Win+L lock screen drops both Win and 'L' key-ups; Ctrl+Win+Space must still match and swallow Space.
        Press(NativeMethods.VK_LWIN);
        Press('L');
        Down.Remove(NativeMethods.VK_LWIN);
        Down.Remove('L');
        Press(NativeMethods.VK_LCONTROL);
        Press(NativeMethods.VK_LWIN);
        bool spaceAfterLockSwallowed = Press(NativeMethods.VK_SPACE);
        Release(NativeMethods.VK_SPACE);
        Release(NativeMethods.VK_LWIN);
        Release(NativeMethods.VK_LCONTROL);
        ExpectTrue(spaceAfterLockSwallowed, "Ctrl+Win+Space must still swallow Space after a dropped Win+L key-up");
        ExpectEvents(output, "ptt-down", "hands-free-pressed");

        // Tapping Space twice while holding Ctrl+Win toggles hands-free cleanly without re-firing PTT.
        Press(NativeMethods.VK_LCONTROL);
        Press(NativeMethods.VK_LWIN);
        Press(NativeMethods.VK_SPACE);
        Release(NativeMethods.VK_SPACE);
        Press(NativeMethods.VK_SPACE);
        Release(NativeMethods.VK_SPACE);
        Release(NativeMethods.VK_LWIN);
        Release(NativeMethods.VK_LCONTROL);
        ExpectEvents(output, "ptt-down", "hands-free-pressed", "hands-free-pressed");

        // Releasing Win while keeping Ctrl held clears _pttSwallowedToHandsFree so pressing Win again triggers PTT.
        Press(NativeMethods.VK_LCONTROL);
        Press(NativeMethods.VK_LWIN);
        Press(NativeMethods.VK_SPACE);
        Release(NativeMethods.VK_SPACE);
        Release(NativeMethods.VK_LWIN);
        Press(NativeMethods.VK_LWIN);
        Release(NativeMethods.VK_LWIN);
        Release(NativeMethods.VK_LCONTROL);
        ExpectEvents(output, "ptt-down", "hands-free-pressed", "ptt-down", "ptt-up");

        // Pressing Ctrl+Space+Win (Space before Win) triggers hands-free directly and masks Win menu.
        _winMaskCount = 0;
        Press(NativeMethods.VK_LCONTROL);
        bool earlySpaceSwallowed = Press(NativeMethods.VK_SPACE);
        Press(NativeMethods.VK_LWIN);
        bool earlySpaceUpSwallowed = Release(NativeMethods.VK_SPACE);
        Release(NativeMethods.VK_LCONTROL);
        Release(NativeMethods.VK_LWIN);
        ExpectTrue(!earlySpaceSwallowed && !earlySpaceUpSwallowed, "Un-swallowed Space down must not swallow Space up");
        ExpectTrue(_winMaskCount > 0, "Ctrl+Space+Win must mask the Windows Start Menu");
        ExpectEvents(output, "hands-free-pressed");

        // Recover if Space key-up was lost (e.g. UAC while holding Ctrl+Win+Space).
        Press(NativeMethods.VK_LCONTROL);
        Press(NativeMethods.VK_LWIN);
        Press(NativeMethods.VK_SPACE);
        Down.Remove(NativeMethods.VK_LCONTROL);
        Down.Remove(NativeMethods.VK_LWIN);
        Down.Remove(NativeMethods.VK_SPACE);
        Press('A');
        Release('A');
        bool normalSpaceSwallowed = Press(NativeMethods.VK_SPACE);
        Release(NativeMethods.VK_SPACE);
        ExpectTrue(!normalSpaceSwallowed, "Normal Space must recover after a lost swallowed Space key-up");
        ExpectEvents(output, "ptt-down", "hands-free-pressed");

        Console.SetOut(stdout);
        Console.WriteLine("Windows hotkey sequences passed.");
    }

    private static int _winMaskCount = 0;

    private static bool Press(int vk)
    {
        bool swallowed = Program.ProcessKeyboardEvent(vk, true, false, Down.Contains, () => _winMaskCount++);
        if (!swallowed) Down.Add(vk);
        return swallowed;
    }

    private static bool Release(int vk)
    {
        bool swallowed = Program.ProcessKeyboardEvent(vk, false, false, Down.Contains, () => _winMaskCount++);
        Down.Remove(vk);
        return swallowed;
    }

    private static void ExpectTrue(bool condition, string message)
    {
        if (!condition)
        {
            throw new InvalidOperationException(message);
        }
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
