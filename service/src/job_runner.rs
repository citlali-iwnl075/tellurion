//! Hidden `--job-runner <parent-pid> -- <program> [args...]` mode (S89).
//!
//! Node starts every dispatched CLI through this mode on Windows. The runner
//! creates a Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, puts itself
//! in the job, and then starts the CLI with `std::process::Command` so the CLI
//! and every process it spawns are members of the job. Whenever the runner
//! process ends (the parent Electron process died, node aborted the run, the
//! runner crashed), Windows closes the job handle and terminates the whole
//! process tree.

#[cfg(windows)]
pub fn run(args: &[String]) -> i32 {
    run_windows(args)
}

// Electron creates one detached session per run. Never signal a group we do not lead.
#[cfg(target_os = "macos")]
pub fn run(args: &[String]) -> i32 {
    unsafe extern "C" {
        fn getppid() -> i32;
        fn getpgrp() -> i32;
        fn kill(pid: i32, sig: i32) -> i32;
    }
    let group = std::process::id() as i32;
    let Some(parent) = args.first().and_then(|s| s.parse::<i32>().ok()) else {
        return 64;
    };
    if args.len() < 3 || args[1] != "--" || parent <= 1 || group <= 1
        || unsafe { getpgrp() != group || getppid() != parent }
    {
        return 64;
    }
    let Ok(mut child) = std::process::Command::new(&args[2]).args(&args[3..]).spawn() else {
        return 127;
    };
    loop {
        let status = child.try_wait();
        if unsafe { getppid() != parent } || status.is_err() {
            // Includes this runner. Normally Electron cleans the group on our exit.
            unsafe { kill(-group, 9) };
            return 1;
        }
        if let Ok(Some(exit)) = status {
            return exit.code().unwrap_or(1);
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
pub fn run(_args: &[String]) -> i32 {
    eprintln!("job-runner: only supported on Windows");
    64
}

#[cfg(windows)]
fn run_windows(args: &[String]) -> i32 {
    use std::os::windows::io::AsRawHandle;
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    use windows_sys::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0, WAIT_TIMEOUT};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject,
    };
    use windows_sys::Win32::System::Threading::{
        CREATE_NO_WINDOW, GetCurrentProcess, INFINITE, OpenProcess, PROCESS_SYNCHRONIZE,
        WaitForMultipleObjects, WaitForSingleObject,
    };

    if args.len() < 3 || args[1] != "--" {
        eprintln!("job-runner: usage: --job-runner <parent-pid> -- <program> [args...]");
        return 64;
    }
    let Ok(parent_pid) = args[0].parse::<u32>() else {
        eprintln!("job-runner: invalid parent pid");
        return 64;
    };
    let program = &args[2];
    let program_args = &args[3..];

    unsafe {
        // Take the parent handle first: if the parent is already gone, do not
        // start anything at all.
        let parent = OpenProcess(PROCESS_SYNCHRONIZE, 0, parent_pid);
        if parent.is_null() {
            return 1;
        }
        if WaitForSingleObject(parent, 0) != WAIT_TIMEOUT {
            CloseHandle(parent);
            return 1;
        }

        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            CloseHandle(parent);
            return 1;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        ) == 0
        {
            CloseHandle(job);
            CloseHandle(parent);
            return 1;
        }
        // Put the runner itself in the job; children inherit the job.
        if AssignProcessToJobObject(job, GetCurrentProcess()) == 0 {
            CloseHandle(job);
            CloseHandle(parent);
            return 1;
        }

        // std::process::Command handles Windows argument quoting (including
        // .cmd/.bat escaping) for us; stdin/stdout/stderr are the inherited
        // pipes from node.
        let mut command = Command::new(program);
        command
            .args(program_args)
            .stdin(Stdio::inherit())
            .stdout(Stdio::inherit())
            .stderr(Stdio::inherit())
            .creation_flags(CREATE_NO_WINDOW);
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(error) => {
                eprintln!("job-runner: cannot start program: {error}");
                return 1;
            }
        };

        // Wait for either the CLI to exit or the parent to die.
        let handles = [
            child.as_raw_handle() as windows_sys::Win32::Foundation::HANDLE,
            parent,
        ];
        let wait = WaitForMultipleObjects(2, handles.as_ptr(), 0, INFINITE);
        if wait == WAIT_OBJECT_0 {
            let code = child
                .wait()
                .ok()
                .and_then(|status| status.code())
                .unwrap_or(1);
            // Do not close the job handle explicitly: the runner is a member
            // of the job, so closing it would terminate the runner before the
            // exit code is reported. Process exit closes the handle, and
            // KILL_ON_JOB_CLOSE then removes any descendants the CLI left.
            std::process::exit(code);
        }
        // Parent died (or the wait failed): kill everything in the job. The
        // runner is a member too, so this also ends the runner.
        TerminateJobObject(job, 1);
        let _ = CloseHandle(parent);
        1
    }
}
