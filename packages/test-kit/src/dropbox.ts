// @ossys/test-kit/dropbox: the stand-in for Dropbox the base's tests serve as /home (packages/modules/test/fake-dropbox.ts),
// for a component's spec that suspends and resumes a session, which needs /home in the user's storage.
export { FakeDropbox } from "../../modules/test/fake-dropbox.ts";
