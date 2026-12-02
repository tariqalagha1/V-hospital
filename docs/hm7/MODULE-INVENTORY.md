# HM7 → VH module inventory

Generated from `docs/hm7/schema-map.json` (243 tables, 254 indexes, 0 views, 0 triggers, 316 inferred relationships) against the live VH database (43 tables).

| domain | HM7 tables | HM7 rows | money cols typed float | VH tables | status |
|---|---|---|---|---|---|
| AI | 4 | 0 | 0 | 4 | **COVERED** |
| Pharmacy | 12 | 53 | 6 | 6 | **PARTIAL** |
| Insurance & claims | 11 | 0 | 8 | 1 | **THIN** |
| Optical retail | 11 | 0 | 4 | 0 | **MISSING** |
| Procurement & banking | 28 | 1 | 15 | 0 | **MISSING** |
| Billing & finance | 13 | 217 | 12 | 7 | **PARTIAL** |
| Orders, lab & imaging | 11 | 181 | 3 | 5 | **PARTIAL** |
| Clinical records | 46 | 277 | 13 | 5 | **THIN** |
| Patient & registration | 16 | 29 | 0 | 2 | **THIN** |
| Inventory & procurement | 11 | 2 | 4 | 3 | **PARTIAL** |
| Scheduling & resources | 7 | 17 | 0 | 1 | **THIN** |
| HR & access control | 12 | 2492 | 0 | 4 | **PARTIAL** |
| Forms & templates | 10 | 444 | 0 | 0 | **MISSING** |
| Tasks & events | 11 | 37 | 0 | 0 | **MISSING** |
| Documents & content | 13 | 16 | 11 | 1 | **THIN** |
| Communication | 5 | 0 | 0 | 0 | **MISSING** |
| Reporting & audit | 1 | 0 | 0 | 1 | **COVERED** |
| System & configuration | 18 | 38 | 0 | 4 | **THIN** |
| unclassified | 3 | 0 | 1 | 0 | **UNCLASSIFIED** |
| **total** | **243** | | | **43** | |

## Heaviest tables per domain (by row count)

- **AI** — `VS_AIChatSession` (0), `VS_AIModel` (0), `VS_AIPrompt` (0), `VS_PatientAIChatSession` (0)
- **Pharmacy** — `VS_DrugName` (14), `VS_DrugPrescription` (13), `VS_DrugQuantity` (9), `VS_DrugGroup` (8), `VS_DrugDosage` (5)
- **Insurance & claims** — `VS_ClaimsProcessorConfig` (0), `VS_Copayer` (0), `VS_CopayerAffiliate` (0), `VS_CopayerEligibleItem` (0), `VS_CopayerPlan` (0)
- **Optical retail** — `VS_ContactLensBlend` (0), `VS_ContactLensColor` (0), `VS_ContactLensManufacturer` (0), `VS_ContactLensName` (0), `VS_RetailSale` (0)
- **Procurement & banking** — `VS_CompanyAccount` (1), `VS_Bank` (0), `VS_BankAccount` (0), `VS_CompanyBank` (0), `VS_CompanyBankAccount` (0)
- **Billing & finance** — `VS_Currency` (216), `VS_CommunicationAccount` (1), `VS_CustomerEstimate` (0), `VS_CustomerEstimateLine` (0), `VS_CustomerInvoice` (0)
- **Orders, lab & imaging** — `VS_MedicalTest` (169), `VS_TestSpecimenSource` (7), `VS_MedicalTestGroup` (5), `VS_CustomerOrder` (0), `VS_CustomerOrderLine` (0)
- **Clinical records** — `VS_PatientFinding` (82), `VS_PatientConsultationFinding` (42), `VS_PatientFormValue` (40), `VS_PatientManagement` (25), `VS_PatientConsultationManagement` (23)
- **Patient & registration** — `VS_Contact` (12), `VS_PatientDocument` (8), `VS_ContactPicture` (3), `VS_EventContact` (3), `VS_Patient` (3)
- **Inventory & procurement** — `VS_Item` (1), `VS_ItemCategory` (1), `VS_BillOfMaterials` (0), `VS_BillOfMaterialsLine` (0), `VS_BriefcaseSyncItem` (0)
- **Scheduling & resources** — `VS_Bed` (10), `VS_Room` (6), `VS_Calendar` (1), `VS_CalendarFolder` (0), `VS_EventResource` (0)
- **HR & access control** — `VS_GroupUIPermission` (2475), `VS_UserGroup` (6), `VS_GroupRole` (3), `VS_Role` (3), `VS_User` (3)
- **Forms & templates** — `VS_FormTemplateField` (177), `VS_FormField` (154), `VS_ReportTemplate` (86), `VS_FormTemplate` (12), `VS_DataEntryTemplateCategory` (11)
- **Tasks & events** — `VS_EventCategory` (21), `VS_Event` (9), `VS_TaskFolder` (4), `VS_Task` (3), `VS_PlanAction` (0)
- **Documents & content** — `VS_CommunicationTemplate` (8), `VS_DocumentFolder` (4), `VS_Document` (3), `VS_BriefcaseFolder` (1), `VS_Briefcase` (0)
- **Communication** — `VS_Campaign` (0), `VS_CampaignLog` (0), `VS_Message` (0), `VS_WebSyncLog` (0), `VS_WebSyncSetting` (0)
- **Reporting & audit** — `VS_CommitLog` (0)
- **System & configuration** — `VS_Group` (15), `VS_Module` (10), `VS_Setting` (6), `VS_Customer` (3), `VS_BiometricDevice` (1)
- **unclassified** — `VS_DicomProvider` (0), `VS_DicomProviderCredential` (0), `VS_FinancialDocAdjustment` (0)

## VH equivalents referenced but absent

- none
