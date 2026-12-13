import type {
  ProfessionalCategoryDefinition,
  StandardProfessionalCategory
} from '../types/daktari';

export const TANZANIA_REGIONS = [
  'Dar es Salaam',
  'Morogoro',
  'Arusha',
  'Mbeya',
  'Mwanza',
  'Dodoma',
  'Kilimanjaro',
  'Tanga',
  'Iringa',
  'Tabora',
  'Kagera',
  'Shinyanga',
  'Mara',
  'Kigoma',
  'Ruvuma',
  'Singida',
  'Manyara',
  'Pwani',
  'Lindi',
  'Mtwara',
  'Geita',
  'Simiyu',
  'Njombe',
  'Katavi',
  'Songwe',
  'Zanzibar Mjini Magharibi',
  'Zanzibar Kaskazini Unguja',
  'Zanzibar Kusini Unguja',
  'Pemba Kaskazini',
  'Pemba Kusini'
];

export const LIVESTOCK_SPECIALTIES_OPTIONS = [
  'Kuku & Ndege wa Kienyeji',
  'Kuku wa Nyama (Broiler)',
  'Kuku wa Mayai (Layers)',
  'Kuku Chotara (Sasso / Kuroiler)',
  'Ng\'ombe wa Maziwa',
  'Ng\'ombe wa Nyama',
  'Mbuzi wa Maziwa & Nyama',
  'Kondoo',
  'Nguruwe',
  'Sungura',
  'Samaki wa Mabwawa',
  'Nyuki & Asali'
];

export const VET_SERVICES_OPTIONS = [
  'Ziara ya Shamba (Farm Visit)',
  'Ushauri wa Afya & Tiba ya Magonjwa',
  'Chanjo za Mifugo (Vaccinations)',
  'Upandishaji kwa Chupa (Artificial Insemination - AI)',
  'Upasuaji wa Mifugo (Veterinary Surgery)',
  'Huduma ya Uzazi & Kuzaa (Obstetrics)',
  'Uchunguzi wa Vipimo vya Maabara',
  'Huduma ya Dharura 24/7',
  'Mipango ya Ulishaji & Lishe Bora',
  'Ukataji Pembe & Kuhasi (Castration / Dehorning)'
];

/**
 * V2.1 Standardized Professional Categories (exact 3 categories)
 */
export const STANDARD_PROFESSIONAL_CATEGORIES: readonly StandardProfessionalCategory[] = [
  'VETERINARIAN',
  'ANIMAL_HEALTH_PARAPROFESSIONAL',
  'LIVESTOCK_EXTENSION_OFFICER'
] as const;

/**
 * V2.1 Category Definitions with Swahili & English display labels
 * and category-specific registration requirements.
 */
export const PROFESSIONAL_CATEGORY_DEFINITIONS: Record<
  StandardProfessionalCategory,
  ProfessionalCategoryDefinition
> = {
  VETERINARIAN: {
    code: 'VETERINARIAN',
    labelEn: 'Veterinarian',
    labelSw: 'Daktari wa Mifugo (Veterinarian)',
    shortLabelSw: 'Daktari wa Mifugo',
    descriptionSw:
      'Daktari wa mifugo aliyehitimu shahada ya udaktari wa tiba ya mifugo na kuthibitishwa na mamlaka husika.',
    requiresAuthorityRegistrationNumber: true,
    defaultRequiresExpiryDate: true,
    legacyAliases: [
      'Veterinarian',
      'veterinarian',
      'Veterinary Surgeon',
      'Daktari wa Mifugo',
      'BVM',
      'DVM'
    ]
  },
  ANIMAL_HEALTH_PARAPROFESSIONAL: {
    code: 'ANIMAL_HEALTH_PARAPROFESSIONAL',
    labelEn: 'Animal Health Paraprofessional',
    labelSw: 'Mtaalamu Msaidizi wa Afya ya Mifugo (Animal Health Paraprofessional)',
    shortLabelSw: 'Mtaalamu Msaidizi wa Afya ya Mifugo',
    descriptionSw:
      'Mtaalamu msaidizi wa afya ya mifugo mwenye stashahada au cheti aliyethibitishwa na mamlaka husika.',
    requiresAuthorityRegistrationNumber: true,
    defaultRequiresExpiryDate: true,
    legacyAliases: [
      'Animal Health Professional',
      'animal health professional',
      'Animal Health Paraprofessional',
      'Animal Health Technologist',
      'Afisa Afya ya Mifugo'
    ]
  },
  LIVESTOCK_EXTENSION_OFFICER: {
    code: 'LIVESTOCK_EXTENSION_OFFICER',
    labelEn: 'Livestock Extension Officer',
    labelSw: 'Afisa Ugani wa Mifugo (Livestock Extension Officer)',
    shortLabelSw: 'Afisa Ugani wa Mifugo',
    descriptionSw:
      'Afisa ugani wa mifugo aliyethibitishwa kutoa ushauri wa ufugaji bora, ulishaji na usimamizi wa mifugo.',
    requiresAuthorityRegistrationNumber: true,
    defaultRequiresExpiryDate: true,
    legacyAliases: [
      'Livestock Extension Professional',
      'livestock extension professional',
      'Livestock Extension Officer',
      'Livestock Officer',
      'Afisa Ugani wa Mifugo'
    ]
  }
};

/**
 * Legacy options preserved for existing UI components during Phase 1A
 */
export const PROFESSIONAL_TYPES_OPTIONS = [
  {
    value: 'Veterinarian',
    standardCategory: 'VETERINARIAN' as StandardProfessionalCategory,
    label: 'Daktari wa Mifugo (Veterinarian - BVM / DVM)',
    description: 'Daktari mwenye shahada ya Udaktari wa Tiba ya Mifugo na usajili wa VCT.'
  },
  {
    value: 'Animal Health Professional',
    standardCategory: 'ANIMAL_HEALTH_PARAPROFESSIONAL' as StandardProfessionalCategory,
    label: 'Afisa Afya ya Mifugo (Animal Health Technologist / Officer)',
    description: 'Mtaalamu mwenye stashahada au cheti cha afya ya mifugo na uzalishaji.'
  },
  {
    value: 'Livestock Extension Professional',
    standardCategory: 'LIVESTOCK_EXTENSION_OFFICER' as StandardProfessionalCategory,
    label: 'Afisa Ugani wa Mifugo (Livestock Extension Officer)',
    description: 'Mtaalamu wa ushauri wa ufugaji bora, ulishaji, na usimamizi wa mashamba.'
  }
];

