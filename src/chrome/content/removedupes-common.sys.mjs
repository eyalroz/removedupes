export var RemoveDupes;
RemoveDupes = {};

const { MailServices } = ChromeUtils.importESModule("resource:///modules/MailServices.sys.mjs");
const { XPCOMUtils   } = ChromeUtils.importESModule("resource://gre/modules/XPCOMUtils.sys.mjs");

// for some reason this is no longer defined recent Seamonkey trunk versions
RemoveDupes.FolderFlags = {
  Inbox:   Ci.nsMsgFolderFlags?.Inbox   ?? 0x1000,
  Virtual: Ci.nsMsgFolderFlags?.Virtual ?? 0x0020,
  Trash:   Ci.nsMsgFolderFlags?.Trash   ?? 0x0100,
};

RemoveDupes.MessageStatusFlags = {
  READ:            0x00000001,
  REPLIED:         0x00000002,
  MARKED:          0x00000004,
  EXPUNGED:        0x00000008,
  HAS_RE:          0x00000010,
  ELIDED:          0x00000020,
  FEED_MSG:        0x00000040,
  OFFLINE:         0x00000080,
  WATCHED:         0x00000100,
  SENDER_AUTHED:   0x00000200,
  PARTIAL:         0x00000400,
  QUEUED:          0x00000800,
  FORWARDED:       0x00001000,
//  PRIORITIES:      0x0000E000,
//  NEW:             0x00010000,
//  THREAD_IGNORED:  0x00040000,
  IMAP_DELETED:    0x00200000,
//  MDN_REPORT_NEEDED: 0x00400000,
//  MDN_REPORT_SENT: 0x00800000,
  IS_TEMPLATE:     0x01000000,
  HAS_ATTACHMENTS: 0x10000000
// LABELS:         0x0E000000;
};

XPCOMUtils.defineLazyServiceGetter(
  RemoveDupes, 'AlertsService', '@mozilla.org/alerts-service;1', 'nsIAlertsService');

RemoveDupes.showNotification = function (appWindow, notificationName) {
  let text = RemoveDupes.Strings.getByName(notificationName);
  let title = RemoveDupes.Strings.getByName("title");
  const NoImage = null;
  RemoveDupes.AlertsService.showAlertNotification(NoImage, title, text);
};

RemoveDupes.namedAlert = function (appWindow, alertName) {
  let text = RemoveDupes.Strings.getByName(alertName);
  let title = RemoveDupes.Strings.getByName("title");
  Services.prompt.alert(appWindow, title, text);
};

//---------------------------------------------------------

RemoveDupes.Strings = {};

RemoveDupes.Strings.format = function (stringName, formatArguments) {
  const args = formatArguments ? Array.from(formatArguments) : [];
  return this.Bundle.formatStringFromName(`removedupes.${stringName}`, args);
};

RemoveDupes.Strings.getByName = (stringName) => RemoveDupes.Strings.format(stringName, []);

ChromeUtils.defineLazyGetter(RemoveDupes.Strings, "Bundle",
  () => Services.strings.createBundle("chrome://removedupes/locale/removedupes.properties")
);

//---------------------------------------------------------

ChromeUtils.defineLazyGetter(RemoveDupes, 'Prefs', () => {
  let Preferences = ChromeUtils.importESModule("resource://gre/modules/Preferences.sys.mjs").Preferences;
  return new Preferences('extensions.removedupes.');
});

//---------------------------------------------------------

RemoveDupes.StatusBar = {};

RemoveDupes.StatusBar.statusFeedback = function (windowWithStatusBar) {
  return windowWithStatusBar.MsgStatusFeedback ?? windowWithStatusBar.statusFeedback ?? windowWithStatusBar.MessageStatusFeedback;
};

RemoveDupes.StatusBar.showProgress = function (windowWithStatusBar, progressFraction) {
  return this.statusFeedback(windowWithStatusBar)?.showProgress?.(progressFraction);
};

RemoveDupes.StatusBar.setStatus = function (windowWithStatusBar, statusString) {
  this.statusFeedback(windowWithStatusBar)?.showStatusString(statusString);
};

RemoveDupes.StatusBar.setNamedStatus = function (windowWithStatusBar, stringName, formatArguments) {
  let formattedString = RemoveDupes.Strings.format(stringName, formatArguments);
  this.setStatus(windowWithStatusBar, formattedString);
};

//---------------------------------------------------------

RemoveDupes.Removal = {};

RemoveDupes.Removal.getLocalFoldersTrashFolder = function () {
  let result = null;
  try {
    let accountManager = Cc["@mozilla.org/messenger/account-manager;1"].getService(Ci.nsIMsgAccountManager);
    result = accountManager.localFoldersServer.rootFolder.getFolderWithFlags(RemoveDupes.FolderFlags.Trash);
  } catch (ex) {
    // We did our best... let's just return _something_
  }
  if (!result || result == "") {
    return 'mailbox://nobody@Local%20Folders/Trash';
  }
  return result;
};

// This function is called from removeDuplicateMessageas,
// either after the dupes are collected,
// without displaying the dialog, in which case each element in the hash is
// an array of Uri's and haveMessageRecords is false, or after displaying the
// dialog, in which case the elements have been replaced with messageRecord
// objects (which also include indications of which messages to keep)
//
// Function returns a hash-map from folder URIs to folder object reference +
// list of headers

RemoveDupes.Removal.arrangeMessagesByFolder = function (messageSetsHashMap, haveMessageRecords) {
  let messagesByFolder = Object.create(null); // TODO: Consider using a Map
  for (const hashValue in messageSetsHashMap) {
    let messageSet = messageSetsHashMap[hashValue]; // cleaner iteration please!
    let messageUri;
    for (const messageInfo of messageSet) {
      if (haveMessageRecords) {
        const dupeMessageRecord = messageInfo;
        if (dupeMessageRecord.toKeep) { continue; }
        messageUri = dupeMessageRecord.uri;
      } else {
        messageUri = messageInfo;
      }
      let messageHeader = MailServices.messageServiceFromURI(messageUri).messageURIToMsgHdr(messageUri);
      let folderUri = messageHeader.folder.URI;
      let folderEntry = messagesByFolder[folderUri] ?? {
        folder : messageHeader.folder,
        messageHeaders : []
      };
      messagesByFolder[folderUri] = folderEntry;
      folderEntry.messageHeaders.push(messageHeader);
    }
  }
  return messagesByFolder;
};

// Returns true on success, false on failure
RemoveDupes.Removal.moveMessages = function (
  appWindow, windowWithStatusBar, messageSetsHashMap, targetFolder, haveMessageRecords)  {
  let messagesByFolder = this.arrangeMessagesByFolder(messageSetsHashMap, haveMessageRecords);

  // TODO: iterate with field binding, e.g. for(const [key, { foo, bar }] of map) {
  for (let folderUri in messagesByFolder) {
    if (folderUri == targetFolder.URI) continue;
    try {
      RemoveDupes.Removal.moveMessagesFromFolder(
        windowWithStatusBar,
        messagesByFolder[folderUri].folder,
        messagesByFolder[folderUri].messageHeaders,
        targetFolder);
    } catch (ex) {
      appWindow.alert(RemoveDupes.Strings.format('failed_to_move_to_folder', [targetFolder.URI]));
      console.log(`Failed moving messages from folder\n${folderUri}\nto folder\n${targetFolder.URI} :\n${ex}`);
      return false;
    }
  }
  return true;
};

RemoveDupes.Removal.moveMessagesFromFolder = function (windowWithStatusBar, sourceFolder, removalMessageHdrs, targetFolder) {
  const MovingNotCopying = true;
  const NoListener = null;
  const AllowUndo = true;
  const Interactive = true;
  RemoveDupes.StatusBar.setNamedStatus(windowWithStatusBar, 'moving_messages_from_to',
    [removalMessageHdrs.length, sourceFolder.abbreviatedName, targetFolder.abbreviatedName]);
  return MailServices.copy.copyMessages(
    sourceFolder, removalMessageHdrs, targetFolder,
    MovingNotCopying, NoListener, Interactive, AllowUndo);
};

RemoveDupes.Removal.deleteMessageFromFolder = function (appWindow, windowWithStatusBar, removalMessageHdrs, folder, folderUri) {
  try {
    RemoveDupes.StatusBar.setNamedStatus(windowWithStatusBar, 'deleting_messages_from',
      [removalMessageHdrs.length, folder.abbreviatedName]);
    const IsInteractive = true;
    const DoDeleteStorage = true;
    const IsNotMove = false; // We're deleting, not moving
    const NoListener = null;
    const AllowUndo = true; // does this really work? I doubt it...
    folder.deleteMessages(removalMessageHdrs, IsInteractive, DoDeleteStorage, IsNotMove, NoListener, AllowUndo);
    return true;
  } catch (ex) {
    appWindow.alert(RemoveDupes.Strings.getByName('failed_to_erase')); // todo: make this folder specific?
    console.error(`Failed erasing ${removalMessageHdrs.length} messages from folder ${
      folder.abbreviatedName}\n(${folderUri}):\n${ex}`);
    RemoveDupes.StatusBar.setNamedStatus(windowWithStatusBar, 'failed_erasing_from_folder', [folder.abbreviatedName]);
    return false;
  }
};

RemoveDupes.Removal.deleteMessages = function (appWindow, windowWithStatusBar, messageSetsHashMap, haveMessageRecords)  {
  // note that both messenger and windowWithStatusBar, have to be defined! if we're running from the
  // overlay of the 3-pane window, then this is ensured; otherwise,
  // the dupes review dialog should have gotten it as a parameter
  // and set a window-global variable of its own

  let messagesByFolder = this.arrangeMessagesByFolder(messageSetsHashMap, haveMessageRecords);
  let anyDeletionsPerformed = false; // if we abort right away, the dialog can stay open, so the "accept" is cancelled
  let needConfirmation = RemoveDupes.Prefs.get("confirm_permanent_deletion", true);

// TODO: iterate with field binding, e.g. for(const [key, { foo, bar }] of map) {
  for (let folderUri in messagesByFolder) {
    let { folder, messageHeaders } = messagesByFolder[folderUri];
    let numMessagesToDelete = messageHeaders.length;
    let confirmationRequestMessage = RemoveDupes.Strings.format('confirm_permanent_deletion_from_folder',
      [numMessagesToDelete, folder.abbreviatedName]);
    if (needConfirmation && !appWindow.confirm(confirmationRequestMessage)) {
      appWindow.alert(RemoveDupes.Strings.getByName('deletion_aborted'));
      break;
    }
    let deletionSucceeded = RemoveDupes.Removal.deleteMessagesFromFolder(
      appWindow, windowWithStatusBar, messageHeaders, folder, folderUri);
    if (!deletionSucceeded) { break; }
    anyDeletionsPerformed = true;
  }
  return anyDeletionsPerformed;
};
