-- Disposable pre-ledger fixture. Load after the currency migration only.
INSERT INTO "User" (id,"firstName",email,"passwordHash","updatedAt")
VALUES ('legacy','Fixture','legacy@example.invalid','-',now());
INSERT INTO "UserAssetType" (id,"userId",name) VALUES ('cash','legacy','Cash');
INSERT INTO "Asset" (id,"userId",name,"typeId",value,"updatedAt") VALUES
('one','legacy','One','cash',90.1234,now()), ('two','legacy','Two','cash',60,now()),
('empty','legacy','Zero','cash',0,now());
INSERT INTO "Transaction" (id,"userId","assetId","toAssetId",type,amount,date)
VALUES ('before','legacy','one','two','TRANSFER',10,now());
