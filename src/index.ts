import * as contract from "./contract";
import * as reader from "./sdk/reader";
import * as writer from "./sdk/writer";
import * as crypto from "./sdk/crypto";
import * as wallet from "./sdk/utils/wallet";
import * as constants from "./sdk/constants";
import * as utils from "./sdk/utils";
import {setRpcUrl, getRpcUrl, setSenderUrl, getSenderUrl} from "./sdk/utils/connection_helper";

export {contract, reader, writer, crypto, constants, wallet, utils, setRpcUrl, getRpcUrl, setSenderUrl, getSenderUrl};

const iqlabs = {
    contract,
    reader,
    writer,
    crypto,
    utils,
    wallet,
    constants,
    setRpcUrl,
    getRpcUrl,
    setSenderUrl,
    getSenderUrl,
};

export {iqlabs};
export default iqlabs;
