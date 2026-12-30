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

        // Win+Alt hold -> release emits audio-path-ptt-down -> audio-path-ptt-up and masks Win/Alt menu.
        _winMaskCount = 0;
        Press(NativeMethods.VK_LWIN);
        Press(NativeMethods.VK_LMENU);
        Press(NativeMethods.VK_LMENU); // repeat must not start a second recording
        Release(NativeMethods.VK_LMENU);
        Release(NativeMethods.VK_LWIN);
        ExpectTrue(_winMaskCount > 0, "Win+Alt must mask Start and Alt menus");
        ExpectEvents(output, "audio-path-ptt-down", "audio-path-ptt-up");

        // Win+Alt+R (Game Bar) aborts audio-path PTT via audio-path-ptt-other-key without swallowing R.
        Press(NativeMethods.VK_LWIN);
        Press(NativeMethods.VK_LMENU);
        bool rSwallowed = Press('R');
        Release('R');
        Release(NativeMethods.VK_LMENU);
        Release(NativeMethods.VK_LWIN);
        ExpectTrue(!rSwallowed, "Win+Alt+R must not swallow R so Game Bar continues to work");
        var gameBarActual = output.ToString().Trim();
        var gameBarExpected = "{\"event\":\"audio-path-ptt-down\"}" + Environment.NewLine + "{\"event\":\"audio-path-ptt-other-key\",\"vk\":82}";
        ExpectTrue(gameBarActual == gameBarExpected, "Expected Game Bar abort events with vk 82 but saw: " + gameBarActual);
        output.GetStringBuilder().Clear();

        // Win+Alt+Space upgrades audio-path PTT cleanly to hands-free without stopping on Win+Alt release.
        _winMaskCount = 0;
        Press(NativeMethods.VK_LWIN);
        Press(NativeMethods.VK_LMENU);
        bool apSpaceDown = Press(NativeMethods.VK_SPACE);
        bool apSpaceRepeat = Press(NativeMethods.VK_SPACE);
        bool apSpaceUp = Release(NativeMethods.VK_SPACE);
        Release(NativeMethods.VK_LMENU);
        Release(NativeMethods.VK_LWIN);
        ExpectTrue(apSpaceDown && apSpaceRepeat && apSpaceUp, "Win+Alt+Space must swallow Space down/repeat/up");
        ExpectTrue(_winMaskCount > 0, "Win+Alt+Space must mask Start and Alt menus");
        ExpectEvents(output, "audio-path-ptt-down", "save-audio-path-pressed");

        // Tapping Space twice while holding Win+Alt toggles hands-free audio-file mode without re-firing PTT.
        Press(NativeMethods.VK_LWIN);
        Press(NativeMethods.VK_LMENU);
        Press(NativeMethods.VK_SPACE);
        Release(NativeMethods.VK_SPACE);
        Press(NativeMethods.VK_SPACE);
        Release(NativeMethods.VK_SPACE);
        Release(NativeMethods.VK_LMENU);
        Release(NativeMethods.VK_LWIN);
        ExpectEvents(output, "audio-path-ptt-down", "save-audio-path-pressed", "save-audio-path-pressed");

        // Releasing Alt while keeping Win held clears _audioPathPttSwallowedToHandsFree so pressing Alt again triggers audio-path PTT.
        Press(NativeMethods.VK_LWIN);
        Press(NativeMethods.VK_LMENU);
        Press(NativeMethods.VK_SPACE);
        Release(NativeMethods.VK_SPACE);
        Release(NativeMethods.VK_LMENU);
        Press(NativeMethods.VK_LMENU);
        Release(NativeMethods.VK_LMENU);
        Release(NativeMethods.VK_LWIN);
        ExpectEvents(output, "audio-path-ptt-down", "save-audio-path-pressed", "audio-path-ptt-down", "audio-path-ptt-up");

        // Ctrl+Win+Alt must NOT misfire audio-path-ptt-down while Ctrl is held.
        Press(NativeMethods.VK_LCONTROL);
        Press(NativeMethods.VK_LWIN);
        Press(NativeMethods.VK_LMENU);
        Release(NativeMethods.VK_LMENU);
        Release(NativeMethods.VK_LWIN);
        Release(NativeMethods.VK_LCONTROL);
        ExpectEvents(output, "ptt-down", "ptt-up");

        // Alt+Shift+W swallows W down/up and emits paste-last-audio-path-pressed.
        Press(NativeMethods.VK_LMENU);
        Press(NativeMethods.VK_LSHIFT);
        bool wDownSwallowed = Press('W');
        bool wUpSwallowed = Release('W');
        Release(NativeMethods.VK_LSHIFT);
        Release(NativeMethods.VK_LMENU);
        ExpectTrue(wDownSwallowed && wUpSwallowed, "Alt+Shift+W must swallow W down/up");
        ExpectEvents(output, "paste-last-audio-path-pressed");

        // Bare Enter when hands-free is inactive passes through untouched.
        Program.SetHandsFreeActive(false);
        bool idleEnterDown = Press(NativeMethods.VK_RETURN);
        bool idleEnterUp = Release(NativeMethods.VK_RETURN);
        ExpectTrue(!idleEnterDown && !idleEnterUp, "Bare Enter when idle must not be swallowed");
        ExpectEvents(output);

        // Shift+Enter and Ctrl+Enter while hands-free is active pass through untouched.
        Program.SetHandsFreeActive(true);
        Press(NativeMethods.VK_LSHIFT);
        bool shiftEnterDown = Press(NativeMethods.VK_RETURN);
        bool shiftEnterUp = Release(NativeMethods.VK_RETURN);
        Release(NativeMethods.VK_LSHIFT);
        ExpectTrue(!shiftEnterDown && !shiftEnterUp, "Shift+Enter must not be swallowed in hands-free mode");

        Press(NativeMethods.VK_LCONTROL);
        bool ctrlEnterDown = Press(NativeMethods.VK_RETURN);
        bool ctrlEnterUp = Release(NativeMethods.VK_RETURN);
        Release(NativeMethods.VK_LCONTROL);
        ExpectTrue(!ctrlEnterDown && !ctrlEnterUp, "Ctrl+Enter must not be swallowed in hands-free mode");
        ExpectEvents(output);

        // Bare Enter when hands-free is active is swallowed (down/up), emits hands-free-enter-pressed,
        // and resets _handsFreeActive so a subsequent Enter passes through normally.
        bool hfEnterDown = Press(NativeMethods.VK_RETURN);
        bool hfEnterRepeat = Press(NativeMethods.VK_RETURN);
        bool hfEnterUp = Release(NativeMethods.VK_RETURN);
        ExpectTrue(hfEnterDown && hfEnterRepeat && hfEnterUp, "Bare Enter in hands-free mode must swallow down/repeat/up");
        ExpectEvents(output, "hands-free-enter-pressed");

        bool secondEnterDown = Press(NativeMethods.VK_RETURN);
        bool secondEnterUp = Release(NativeMethods.VK_RETURN);
        ExpectTrue(!secondEnterDown && !secondEnterUp, "Second Enter after hands-free stop must pass through normally");
        ExpectEvents(output);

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
