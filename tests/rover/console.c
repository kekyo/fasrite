/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#include <windows.h>
#include <wchar.h>

static BOOL WINAPI ignore_interrupt(DWORD event) {
    return event == CTRL_C_EVENT;
}

// Isolate CTRL+C from the Node test driver and from any interactive console.
// The parent signals us on stdin after it has received all successful replies.
int main(void) {
    STARTUPINFOW startup = {0};
    PROCESS_INFORMATION child = {0};
    DWORD count, code;
    char command;
    wchar_t *args = GetCommandLineW();
    if (*args == L'"') {
        args = wcschr(args + 1, L'"');
        if (args) ++args;
    } else args = wcschr(args, L' ');
    if (!args || !*args) return 2;
    while (*args == L' ') ++args;
    startup.cb = sizeof(startup);
    startup.dwFlags = STARTF_USESTDHANDLES;
    startup.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
    startup.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
    startup.hStdError = GetStdHandle(STD_ERROR_HANDLE);
    FreeConsole();
    if (!AllocConsole() || !SetConsoleCtrlHandler(NULL, FALSE) ||
        !SetConsoleCtrlHandler(ignore_interrupt, TRUE)) return 3;
    if (!CreateProcessW(NULL, args, NULL, NULL, TRUE, 0, NULL, NULL, &startup, &child)) return 4;
    CloseHandle(child.hThread);
    if (!ReadFile(startup.hStdInput, &command, 1, &count, NULL) || !count ||
        !GenerateConsoleCtrlEvent(CTRL_C_EVENT, 0) ||
        WaitForSingleObject(child.hProcess, 30000) != WAIT_OBJECT_0 ||
        !GetExitCodeProcess(child.hProcess, &code)) {
        TerminateProcess(child.hProcess, 5);
        code = 5;
    }
    CloseHandle(child.hProcess);
    return (int)code;
}
