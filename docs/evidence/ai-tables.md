# HM7 AI tables (observed schema)

## VS_QuestionnaireTemplate
```sql
CREATE TABLE "VS_QuestionnaireTemplate" 
(
	"ID"  INTEGER PRIMARY KEY AUTOINCREMENT,
	"BlobData" BLOB,
	"Name" TEXT,
	"Type" TEXT,
	"CRC" INT,
	"Guid" TEXT,
	"LastModifiedTime" DATETIME,
	"Keywords" TEXT,
	"OwnerID" INT
)
```

## VS_RetailSale
```sql
CREATE TABLE "VS_RetailSale" 
(
	"ID"  INTEGER PRIMARY KEY AUTOINCREMENT,
	"ReadRoleID" INT,
	"WriteRoleID" INT,
	"SynchronizeRoleID" INT,
	"Guid" TEXT,
	"OwnerID" INT,
	"LastModifiedTime" DATETIME,
	"FinancialDocumentID" INT,
	"CustomerID" INT,
	"IsPOSPrinted" INT,
	"DepositID" INT
)
```

## VS_RetailSaleLine
```sql
CREATE TABLE "VS_RetailSaleLine" 
(
	"ID"  INTEGER PRIMARY KEY AUTOINCREMENT,
	"ReadRoleID" INT,
	"WriteRoleID" INT,
	"SynchronizeRoleID" INT,
	"Guid" TEXT,
	"OwnerID" INT,
	"LastModifiedTime" DATETIME,
	"RetailSaleID" INT,
	"ItemID" INT,
	"UnitPrice" DOUBLE,
	"Quantity" DOUBLE,
	"MeasurementUnitID" INT,
	"QuantityBMU" DOUBLE,
	"ReceivedQuantityBMU" DOUBLE,
	"BaseMeasurementUnitID" INT,
	"TaxPercent" DOUBLE,
	"Discount" DOUBLE,
	"ServiceBuyPrice" DECIMAL(15,4),
	"LineCostsCompCurr" DECIMAL(15,4)
)
```

## VS_PatientConsultationComplaintLine
```sql
CREATE TABLE "VS_PatientConsultationComplaintLine" 
(
	"ID"  INTEGER PRIMARY KEY AUTOINCREMENT,
	"Guid" TEXT,
	"LastModifiedTime" DATETIME,
	"PatientConsultationID" INT,
	"ComplaintDate" DATETIME,
	"ComplaintLine" TEXT,
	"RowIndex" INT
)
```

## VS_RetailSaleLineSource
```sql
CREATE TABLE "VS_RetailSaleLineSource" 
(
	"ID"  INTEGER PRIMARY KEY AUTOINCREMENT,
	"Guid" TEXT,
	"LastModifiedTime" DATETIME,
	"RetailSaleLineID" INT,
	"MedicalRecordID" INT,
	"MedicID" INT,
	"SourceObjectURI" TEXT,
	"SourceObjectDate" DATETIME
)
```

## VS_ClaimsProcessorConfig
```sql
CREATE TABLE "VS_ClaimsProcessorConfig" 
(
	"ID"  INTEGER PRIMARY KEY AUTOINCREMENT,
	"ProviderCode" TEXT,
	"UserName" TEXT,
	"UserPassword" TEXT,
	"Guid" TEXT,
	"LastModifiedTime" DATETIME,
	"IsActive" INT,
	"CardReaderID" TEXT,
	"ClaimCurrency" INT,
	"ProviderMobileNo" TEXT,
	"BillAutomatically" INT,
	"MandatoryDiagnosisCode" INT,
	"BackgroundProcesing" INT,
	"BackgroundProcesingMins" INT,
	"SettingsXml" TEXT
)
```

## VS_MedicClaimsField
```sql
CREATE TABLE "VS_MedicClaimsField" 
(
	"ID"  INTEGER PRIMARY KEY AUTOINCREMENT,
	"ClaimsProcessorConfigID" INT,
	"MedicID" INT,
	"MedicCode" TEXT,
	"MedicCodeType" TEXT,
	"Guid" TEXT,
	"LastModifiedTime" DATETIME
)
```

## VS_PatientClaim
```sql
CREATE TABLE "VS_PatientClaim" 
(
	"ID"  INTEGER PRIMARY KEY AUTOINCREMENT,
	"Guid" TEXT,
	"LastModifiedTime" DATETIME,
	"ClaimsProcessorConfigID" INT,
	"ClaimIdentifier" TEXT,
	"ContractNo" TEXT,
	"ContractPlan" TEXT,
	"ContractDescription" TEXT,
	"RequestID" TEXT,
	"RequestDate" DATETIME,
	"PriorApprovalRequestDate" DATETIME,
	"ApprovalDate" DATETIME,
	"ClaimCurrency" INT,
	"PatientClaimStatus" INT,
	"PatientConsultationID" INT,
	"PatientID" INT,
	"PatientIdentifier" TEXT,
	"PatientIdentifierType" INT,
	"CustomerInvoiceID" INT,
	"IsConsultationOnlyClaim" INT,
	"LastErrorMessage" TEXT,
	"OnlineChecksCount" INT,
	"LockedBy" TEXT,
	"LockDate" DATETIME,
	"MedicCode" TEXT,
	"MedicCodeType" TEXT,
	"FirstDiagnosisCode" TEXT,
	"FirstDiagnosisCodeVersion" TEXT,
	"PatientGuarantorName" TEXT
)
```

## VS_PatientClaimLine
```sql
CREATE TABLE "VS_PatientClaimLine" 
(
	"ID"  INTEGER PRIMARY KEY AUTOINCREMENT,
	"Guid" TEXT,
	"LastModifiedTime" DATETIME,
	"PatientClaimID" INT,
	"LineNo" INT,
	"ItemCode" TEXT,
	"ItemDescription" TEXT,
	"QuantityClaimed" DOUBLE,
	"AmountClaimed" DOUBLE,
	"LineStatus" INT,
	"LineMessage" TEXT,
	"PatientShareAmount" DOUBLE,
	"ClaimableItemURI" TEXT
)
```

## VS_PatientAIChatSession
```sql
CREATE TABLE "VS_PatientAIChatSession" 
(
	"ID"  INTEGER PRIMARY KEY AUTOINCREMENT,
	"Guid" TEXT,
	"LastModifiedTime" DATETIME,
	"PatientID" INT,
	"AIChatSessionID" INT
)
```

## VS_AIModel
```sql
CREATE TABLE "VS_AIModel" 
(
	"ID"  INTEGER PRIMARY KEY AUTOINCREMENT,
	"Guid" TEXT,
	"LastModifiedTime" DATETIME,
	"DisplayName" TEXT,
	"ApiName" TEXT,
	"UriString" TEXT,
	"ModelName" TEXT,
	"ApiKey" TEXT
)
```

## VS_AIPrompt
```sql
CREATE TABLE "VS_AIPrompt" 
(
	"ID"  INTEGER PRIMARY KEY AUTOINCREMENT,
	"Guid" TEXT,
	"LastModifiedTime" DATETIME,
	"DisplayName" TEXT,
	"Template" TEXT,
	"ContextName" TEXT,
	"PromptType" INT,
	"OwnerID" INT
)
```

## VS_AIChatSession
```sql
CREATE TABLE "VS_AIChatSession" 
(
	"ID"  INTEGER PRIMARY KEY AUTOINCREMENT,
	"Guid" TEXT,
	"LastModifiedTime" DATETIME,
	"Name" TEXT,
	"TargetIdentifier" TEXT,
	"ContextName" TEXT,
	"CreateDate" DATETIME,
	"Messages" TEXT,
	"OwnerID" INT
)
```

## VS_Campaign
```sql
CREATE TABLE "VS_Campaign" 
(
	"ID"  INTEGER PRIMARY KEY AUTOINCREMENT,
	"Name" TEXT,
	"AccountID" INT,
	"FromID" INT,
	"FromName" TEXT,
	"FromEmail" TEXT,
	"FromPhone" TEXT,
	"Subject" TEXT,
	"Message" TEXT,
	"ListID" INT,
	"StartDate" DATETIME,
	"RecurrencePattern" TEXT,
	"LastExecutionTime" DATETIME,
	"OwnerID" INT,
	"ReadRoleID" INT,
	"WriteRoleID" INT,
	"Guid" TEXT,
	"LastModifiedTime" DATETIME,
	"SynchronizeRoleID" INT,
	"Status" INT,
	"LockedBy" TEXT,
	"LockDate" DATETIME,
	"MessageSentCount" INT,
	"MessageCount" INT,
	"LastExecutionStatus" TEXT
)
```

## VS_CampaignLog
```sql
CREATE TABLE "VS_CampaignLog" 
(
	"ID"  INTEGER PRIMARY KEY AUTOINCREMENT,
	"Name" TEXT,
	"CampaignID" INT,
	"ErrorCode" INT,
	"Status" TEXT,
	"Guid" TEXT,
	"LastModifiedTime" DATETIME,
	"ScheduledDate" DATETIME,
	"MessageSentCount" INT,
	"MessageCount" INT
)
```

## VS_CampaignLogContact
```sql
CREATE TABLE "VS_CampaignLogContact" 
(
	"ID"  INTEGER PRIMARY KEY AUTOINCREMENT,
	"CampaignLogID" INT,
	"ContactID" INT,
	"Destination" TEXT,
	"ErrorCode" INT,
	"Status" TEXT,
	"Response" TEXT,
	"ExtraFields" TEXT,
	"Transaction" TEXT,
	"Guid" TEXT,
	"LastModifiedTime" DATETIME
)
```

