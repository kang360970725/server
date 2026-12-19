CREATE TABLE `sqb_follow_ups` (
  `caseId` VARCHAR(150) NOT NULL,
  `version` INTEGER NOT NULL,
  `day` CHAR(10) NOT NULL,
  `action` VARCHAR(16) NOT NULL,
  `operatorId` INTEGER NOT NULL,
  `note` VARCHAR(200) NOT NULL,
  `paidDay` CHAR(10) NULL,
  `reference` VARCHAR(128) NULL,
  `verifiedKey` CHAR(64) NULL,
  `snapshot` JSON NOT NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`caseId`, `version`),
  UNIQUE INDEX `sqb_follow_ups_verifiedKey_key` (`verifiedKey`),
  INDEX `sqb_follow_ups_day_idx` (`day`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
