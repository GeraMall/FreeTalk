use std::{
    collections::HashMap,
    ffi::c_void,
    sync::{Mutex, MutexGuard, OnceLock},
};

include!(concat!(env!("OUT_DIR"), "/mocked_macos_keychain.rs"));

const SERVICE: &str = "io.freetalk.desktop.refresh-token";
const PENDING_SERVICE: &str = "io.freetalk.desktop.refresh-pending-v1";
const SYNTHETIC_VALUE: &[u8] = b"synthetic-session-vault-fixture";
const ERR_ITEM_NOT_FOUND: i32 = -25300;
static TEST_GATE: Mutex<()> = Mutex::new(());
static MOCK: OnceLock<Mutex<Mock>> = OnceLock::new();

struct Mock {
    value: Option<Vec<u8>>,
    find_error: Option<i32>,
    write_error: i32,
    delete_error: i32,
    adds: usize,
    modifies: usize,
    deletes: usize,
    services: Vec<String>,
    buffers: HashMap<usize, usize>,
    releases: usize,
}

fn state() -> MutexGuard<'static, Mock> {
    MOCK.get_or_init(|| {
        Mutex::new(Mock {
            value: None,
            find_error: None,
            write_error: 0,
            delete_error: 0,
            adds: 0,
            modifies: 0,
            deletes: 0,
            services: vec![],
            buffers: HashMap::new(),
            releases: 0,
        })
    })
    .lock()
    .unwrap()
}

fn fixture() -> MutexGuard<'static, ()> {
    let guard = TEST_GATE.lock().unwrap();
    let mut mock = state();
    assert!(
        mock.buffers.is_empty(),
        "adapter must free every copied secret buffer"
    );
    *mock = Mock {
        value: Some(SYNTHETIC_VALUE.to_vec()),
        find_error: None,
        write_error: 0,
        delete_error: 0,
        adds: 0,
        modifies: 0,
        deletes: 0,
        services: vec![],
        buffers: HashMap::new(),
        releases: 0,
    };
    guard
}

unsafe fn record_service(
    service_len: u32,
    service: *const u8,
    account_len: u32,
    account: *const u8,
) {
    let service =
        std::str::from_utf8(std::slice::from_raw_parts(service, service_len as usize)).unwrap();
    let account = std::slice::from_raw_parts(account, account_len as usize);
    assert!(service == SERVICE || service == PENDING_SERVICE);
    assert!(
        account == b"refresh-token",
        "the established account identity must remain unchanged"
    );
    state().services.push(service.to_owned());
}

#[export_name = "TrlkaSessionTest_SecKeychainFindGenericPassword"]
unsafe extern "C" fn SecKeychainFindGenericPassword(
    _: *const c_void,
    service_len: u32,
    service: *const u8,
    account_len: u32,
    account: *const u8,
    password_len: *mut u32,
    password_data: *mut *mut c_void,
    item: *mut *mut c_void,
) -> i32 {
    record_service(service_len, service, account_len, account);
    let mut mock = state();
    if let Some(error) = mock.find_error {
        return error;
    }
    let Some(value) = mock.value.clone() else {
        return ERR_ITEM_NOT_FOUND;
    };
    let bytes = value.into_boxed_slice();
    let length = bytes.len();
    let data = Box::into_raw(bytes) as *mut u8;
    mock.buffers.insert(data as usize, length);
    *password_len = length as u32;
    *password_data = data.cast();
    *item = 1usize as *mut c_void;
    0
}

#[export_name = "TrlkaSessionTest_SecKeychainAddGenericPassword"]
unsafe extern "C" fn SecKeychainAddGenericPassword(
    _: *const c_void,
    service_len: u32,
    service: *const u8,
    account_len: u32,
    account: *const u8,
    password_len: u32,
    password_data: *const c_void,
    _: *mut *mut c_void,
) -> i32 {
    record_service(service_len, service, account_len, account);
    let mut mock = state();
    mock.adds += 1;
    if mock.write_error != 0 {
        return mock.write_error;
    }
    mock.value =
        Some(std::slice::from_raw_parts(password_data.cast(), password_len as usize).to_vec());
    0
}

#[export_name = "TrlkaSessionTest_SecKeychainItemModifyAttributesAndData"]
unsafe extern "C" fn SecKeychainItemModifyAttributesAndData(
    _: *mut c_void,
    _: *const c_void,
    length: u32,
    data: *const c_void,
) -> i32 {
    let mut mock = state();
    mock.modifies += 1;
    if mock.write_error != 0 {
        return mock.write_error;
    }
    mock.value = Some(std::slice::from_raw_parts(data.cast(), length as usize).to_vec());
    0
}

#[export_name = "TrlkaSessionTest_SecKeychainItemFreeContent"]
unsafe extern "C" fn SecKeychainItemFreeContent(_: *const c_void, data: *mut c_void) -> i32 {
    let length = state()
        .buffers
        .remove(&(data as usize))
        .expect("copied buffer freed exactly once");
    drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(
        data.cast::<u8>(),
        length,
    )));
    0
}

#[export_name = "TrlkaSessionTest_SecKeychainItemDelete"]
unsafe extern "C" fn SecKeychainItemDelete(_: *mut c_void) -> i32 {
    let mut mock = state();
    mock.deletes += 1;
    if mock.delete_error != 0 {
        return mock.delete_error;
    }
    mock.value = None;
    0
}

#[export_name = "TrlkaSessionTest_CFRelease"]
unsafe extern "C" fn CFRelease(_: *const c_void) {
    state().releases += 1;
}

#[test]
fn only_item_not_found_is_absent_and_access_errors_never_mutate_the_entry() {
    let _guard = fixture();
    for status in [-25308, -128, -25293, -50] {
        state().find_error = Some(status);
        assert!(platform::get(SERVICE).is_err());
        assert!(platform::set(SERVICE, b"replacement").is_err());
        assert!(platform::delete(SERVICE).is_err());
        let mock = state();
        assert!(mock.value.as_deref() == Some(SYNTHETIC_VALUE));
        assert_eq!((mock.adds, mock.modifies, mock.deletes), (0, 0, 0));
    }
    state().find_error = Some(ERR_ITEM_NOT_FOUND);
    assert!(platform::get(SERVICE).unwrap().is_none());
    assert!(platform::delete(SERVICE).is_ok());
    assert_eq!(state().deletes, 0);
    assert!(state().value.as_deref() == Some(SYNTHETIC_VALUE));
}

#[test]
fn a_failed_modification_preserves_the_item_and_releases_the_copied_secret() {
    let _guard = fixture();
    state().write_error = -25293;
    assert!(platform::set(SERVICE, b"replacement").is_err());
    let mock = state();
    assert!(mock.value.as_deref() == Some(SYNTHETIC_VALUE));
    assert_eq!((mock.adds, mock.modifies, mock.deletes), (0, 1, 0));
    assert!(mock.buffers.is_empty());
    assert_eq!(mock.releases, 1);
}

#[test]
fn a_failed_deletion_is_reported_without_losing_the_item() {
    let _guard = fixture();
    state().delete_error = -25293;
    assert!(platform::delete(SERVICE).is_err());
    let mock = state();
    assert!(mock.value.as_deref() == Some(SYNTHETIC_VALUE));
    assert_eq!(mock.deletes, 1);
    assert!(mock.buffers.is_empty());
    assert_eq!(mock.releases, 1);
}

#[test]
fn established_service_and_account_identities_are_preserved_for_both_secure_entries() {
    let _guard = fixture();
    for service in [SERVICE, PENDING_SERVICE] {
        assert!(platform::get(service).unwrap().as_deref() == Some(SYNTHETIC_VALUE));
        platform::set(service, SYNTHETIC_VALUE).unwrap();
    }
    let mock = state();
    assert!(mock.services.iter().any(|name| name == SERVICE));
    assert!(mock.services.iter().any(|name| name == PENDING_SERVICE));
    assert!(mock.buffers.is_empty());
    assert_eq!(mock.releases, 4);
}

#[test]
fn adding_a_secure_entry_requires_true_item_not_found_and_does_not_hide_writer_failure() {
    let _guard = fixture();
    state().value = None;
    state().write_error = -25293;
    assert!(platform::set(PENDING_SERVICE, SYNTHETIC_VALUE).is_err());
    assert!(state().value.is_none());
    state().write_error = 0;
    platform::set(PENDING_SERVICE, SYNTHETIC_VALUE).unwrap();
    assert!(state().value.as_deref() == Some(SYNTHETIC_VALUE));
    let mock = state();
    assert_eq!((mock.adds, mock.modifies), (2, 0));
}
