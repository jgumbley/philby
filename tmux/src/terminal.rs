use std::{io, time::Duration};

pub fn readable(timeout: Duration) -> Result<bool, String> {
    let mut descriptor = libc::pollfd {
        fd: 0,
        events: libc::POLLIN,
        revents: 0,
    };
    let result = unsafe { libc::poll(&mut descriptor, 1, timeout.as_millis() as i32) };
    if result < 0 {
        let error = io::Error::last_os_error();
        if error.kind() == io::ErrorKind::Interrupted {
            return Ok(false);
        }
        return Err(error.to_string());
    }
    Ok(result > 0)
}

pub struct RawMode(libc::termios);

impl RawMode {
    pub fn enter() -> Result<Self, String> {
        let mut original = unsafe { std::mem::zeroed() };
        if unsafe { libc::tcgetattr(0, &mut original) } != 0 {
            return Err(io::Error::last_os_error().to_string());
        }
        let mut raw = original;
        unsafe { libc::cfmakeraw(&mut raw) };
        set_mode(&raw)?;
        Ok(Self(original))
    }

    pub fn restore(&self) -> Result<(), String> {
        set_mode(&self.0)
    }
}

fn set_mode(mode: &libc::termios) -> Result<(), String> {
    if unsafe { libc::tcsetattr(0, libc::TCSANOW, mode) } != 0 {
        return Err(io::Error::last_os_error().to_string());
    }
    Ok(())
}

impl Drop for RawMode {
    fn drop(&mut self) {
        let _ = self.restore();
    }
}
